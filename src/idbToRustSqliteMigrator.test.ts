import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertBrc38Equivalent,
  factsOfBrc38,
  migrateAccountIdbToRustSqlite,
  migrationMarkerKey,
  type Brc38Snapshot,
} from './idbToRustSqliteMigrator.ts'

function sampleSnapshot(overrides?: Partial<Brc38Snapshot>): Brc38Snapshot {
  return {
    user: { identityKey: '02aabbcc' },
    sourceStorage: { chain: 'main' },
    tables: {
      outputBaskets: [{ basketId: 1, name: 'default' }],
      transactions: [
        { transactionId: 1, txid: '11'.repeat(32), status: 'completed', satoshis: 25000 },
      ],
      outputs: [
        { outputId: 1, txid: '11'.repeat(32), vout: 0, satoshis: 25000, spendable: true, spentBy: null },
        { outputId: 2, txid: '00'.repeat(32), vout: 1, satoshis: 5000, spendable: false, spentBy: 1 },
      ],
      syncStates: [{ syncStateId: 1, status: 'identified' }],
    },
    ...overrides,
  }
}

test('extracts custody facts ignoring syncStates and passes strict equivalence', () => {
  const source = sampleSnapshot()
  const staged = sampleSnapshot({
    tables: {
      ...source.tables,
      syncStates: [],
    },
  })
  assert.equal(factsOfBrc38(source).spendableSats, 25000)
  assert.equal(factsOfBrc38(source).counts.syncStates, undefined)
  assert.doesNotThrow(() => assertBrc38Equivalent(source, staged))
})

test('migrates legacy IndexedDB BRC-38 into Rust SQLite and persists durable marker', async () => {
  const store = new Map<string, string>()
  const source = sampleSnapshot()
  let importedJson = ''

  const outcome = await migrateAccountIdbToRustSqlite({
    identityKey: '02aabbcc',
    chain: 'main',
    dbName: 'wallet-toolbox-mainnet',
    durableGet: (k) => store.get(k) ?? null,
    durableSet: (k, v) => {
      store.set(k, v)
      return true
    },
    probeRustIdentity: async () => ({ stored: false, txCount: null }),
    exportLegacyIdbBrc38: async () => source,
    importIntoRust: async (json) => {
      importedJson = json
    },
    exportFromRust: async () => JSON.parse(importedJson) as Brc38Snapshot,
  })

  assert.deepEqual(outcome, { status: 'migrated', spendableSats: 25000, txCount: 1 })
  assert.equal(store.get(migrationMarkerKey('02aabbcc')), '1')

  // Subsequent call short-circuits cleanly without probing SQLite or IDB.
  let probeCalls = 0
  const second = await migrateAccountIdbToRustSqlite({
    identityKey: '02aabbcc',
    chain: 'main',
    dbName: 'wallet-toolbox-mainnet',
    durableGet: (k) => store.get(k) ?? null,
    durableSet: () => true,
    probeRustIdentity: async () => {
      probeCalls += 1
      return { stored: false, txCount: null }
    },
    exportLegacyIdbBrc38: async () => null,
    importIntoRust: async () => {},
    exportFromRust: async () => source,
  })
  assert.deepEqual(second, { status: 'already-migrated' })
  assert.equal(probeCalls, 0)
})

test('fails closed without writing marker on any custody mismatch', async () => {
  const store = new Map<string, string>()
  const source = sampleSnapshot()
  const tampered = sampleSnapshot({
    tables: {
      ...source.tables,
      outputs: [
        { outputId: 1, txid: '11'.repeat(32), vout: 0, satoshis: 24999, spendable: true, spentBy: null },
        { outputId: 2, txid: '00'.repeat(32), vout: 1, satoshis: 5000, spendable: false, spentBy: 1 },
      ],
    },
  })

  await assert.rejects(
    () =>
      migrateAccountIdbToRustSqlite({
        identityKey: '02aabbcc',
        chain: 'main',
        dbName: 'wallet-toolbox-mainnet',
        durableGet: (k) => store.get(k) ?? null,
        durableSet: (k, v) => {
          store.set(k, v)
          return true
        },
        probeRustIdentity: async () => ({ stored: false, txCount: null }),
        exportLegacyIdbBrc38: async () => source,
        importIntoRust: async () => {},
        exportFromRust: async () => tampered,
      }),
    /spendable sats.*IndexedDB retained untouched/,
  )

  assert.equal(store.has(migrationMarkerKey('02aabbcc')), false)
})

test('leaves marker unset on no-idb-data so caller falls back to recomposeWallet', async () => {
  const store = new Map<string, string>()
  const outcome = await migrateAccountIdbToRustSqlite({
    identityKey: '02newuser',
    chain: 'main',
    dbName: 'wallet-toolbox-mainnet',
    durableGet: (k) => store.get(k) ?? null,
    durableSet: (k, v) => {
      store.set(k, v)
      return true
    },
    probeRustIdentity: async () => ({ stored: false, txCount: null }),
    exportLegacyIdbBrc38: async () => null,
    importIntoRust: async () => {},
    exportFromRust: async () => sampleSnapshot(),
  })

  assert.deepEqual(outcome, { status: 'no-idb-data' })
  assert.equal(store.has(migrationMarkerKey('02newuser')), false)
})

test('short-circuits when Rust SQLite already holds the identity', async () => {
  const store = new Map<string, string>()
  let exporterCalls = 0
  const outcome = await migrateAccountIdbToRustSqlite({
    identityKey: '02existing',
    chain: 'main',
    dbName: 'wallet-toolbox-mainnet',
    durableGet: (k) => store.get(k) ?? null,
    durableSet: (k, v) => {
      store.set(k, v)
      return true
    },
    probeRustIdentity: async () => ({ stored: true, txCount: 12 }),
    exportLegacyIdbBrc38: async () => {
      exporterCalls += 1
      return sampleSnapshot()
    },
    importIntoRust: async () => {},
    exportFromRust: async () => sampleSnapshot(),
  })

  assert.deepEqual(outcome, { status: 'already-in-sqlite', txCount: 12 })
  assert.equal(exporterCalls, 0)
  assert.equal(store.get(migrationMarkerKey('02existing')), '1')
})
