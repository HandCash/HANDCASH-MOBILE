/**
 * Fail-closed per-account IndexedDB -> Rust SQLite WAL upgrade migrator.
 *
 * Advantage of Hybrid Capacitor over pure native UI: the WebView remains present on
 * upgrade, so existing IndexedDB Wallet Toolbox history (including P2P / managed-change
 * rows on cloud-backup-opted-out or offline devices) can be exported as BRC-38,
 * imported into Rust SQLite, and verified for strict fact equivalence before marking
 * migration complete. Legacy IndexedDB is NEVER deleted by this migrator.
 */

export interface Brc38Snapshot {
  user: { identityKey: string }
  sourceStorage: { chain: string }
  tables: Record<string, unknown> & {
    outputs?: Array<Record<string, unknown>>
    transactions?: Array<Record<string, unknown>>
  }
}

export interface Brc38Facts {
  identityKey: string
  chain: string
  counts: Record<string, number>
  spendableSats: number
  spendableOutpoints: string[]
  transactionStates: string[]
}

export function migrationMarkerKey(identityKey: string): string {
  return `handcash.walletEngine.rustMigrated.v1.${identityKey.trim().toLowerCase()}`
}

/**
 * Extract custody-relevant facts from a BRC-38 document (matching Desktop's
 * `src/wallet/walletEngineMigration.ts`). `syncStates` are excluded because sync
 * checkpoints belong to a database instance rather than account custody.
 */
export function factsOfBrc38(doc: Brc38Snapshot): Brc38Facts {
  const counts: Record<string, number> = {}
  for (const [name, value] of Object.entries(doc.tables ?? {})) {
    if (name === 'syncStates') continue
    if (Array.isArray(value)) counts[name] = value.length
  }
  const outputs = Array.isArray(doc.tables?.outputs) ? doc.tables.outputs : []
  const transactions = Array.isArray(doc.tables?.transactions) ? doc.tables.transactions : []
  const spendable = outputs.filter(
    (output) => output.spendable === true && output.spentBy == null,
  )
  return {
    identityKey: String(doc.user?.identityKey ?? ''),
    chain: String(doc.sourceStorage?.chain ?? ''),
    counts,
    spendableSats: spendable.reduce(
      (sum, output) => sum + Math.max(0, Math.trunc(Number(output.satoshis) || 0)),
      0,
    ),
    spendableOutpoints: spendable
      .map((output) => `${String(output.txid ?? '')}.${Number(output.vout ?? -1)}`)
      .sort(),
    transactionStates: transactions
      .map((tx) => `${String(tx.txid ?? '')}:${String(tx.status ?? '')}`)
      .sort(),
  }
}

/** Throw a detailed error if source and migrated Rust snapshots diverge on any custody fact. */
export function assertBrc38Equivalent(source: Brc38Snapshot, staged: Brc38Snapshot): void {
  const a = factsOfBrc38(source)
  const b = factsOfBrc38(staged)
  const mismatches: string[] = []
  if (a.identityKey !== b.identityKey) mismatches.push('identity')
  if (a.chain !== b.chain) mismatches.push('chain')
  if (a.spendableSats !== b.spendableSats) mismatches.push('spendable sats')
  const allTables = new Set([...Object.keys(a.counts), ...Object.keys(b.counts)])
  const changedTables = [...allTables].filter((t) => (a.counts[t] ?? 0) !== (b.counts[t] ?? 0))
  if (changedTables.length > 0) {
    mismatches.push(`table counts (${changedTables.sort().join(', ')})`)
  }
  if (JSON.stringify(a.spendableOutpoints) !== JSON.stringify(b.spendableOutpoints)) {
    mismatches.push('spendable outpoints')
  }
  if (JSON.stringify(a.transactionStates) !== JSON.stringify(b.transactionStates)) {
    mismatches.push('transaction states')
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Rust SQLite migration verification failed (${mismatches.join(', ')}); IndexedDB retained untouched`,
    )
  }
}

export interface IdToRustMigrationDeps {
  identityKey: string
  chain: 'main' | 'test'
  dbName: string
  durableGet: (key: string) => string | null
  durableSet: (key: string, value: string) => boolean
  probeRustIdentity: (dbName: string, identityKey: string) => Promise<{ stored: boolean; txCount: number | null }>
  exportLegacyIdbBrc38: (identityKey: string) => Promise<Brc38Snapshot | null>
  importIntoRust: (snapshotJson: string) => Promise<void>
  exportFromRust: () => Promise<Brc38Snapshot>
}

export type IdToRustMigrationOutcome =
  | { status: 'already-migrated' }
  | { status: 'already-in-sqlite'; txCount: number | null }
  | { status: 'no-idb-data' }
  | { status: 'migrated'; spendableSats: number; txCount: number }

/**
 * Migrate one account's IndexedDB Toolbox history into Rust SQLite WAL.
 *
 * Fail-closed guarantees:
 * - Never overwrites an already-populated Rust SQLite identity.
 * - Never marks migrated when IndexedDB has no user row (caller must run `recomposeWallet`).
 * - Verifies full BRC-38 fact equivalence before persisting the durable marker.
 * - Never deletes IndexedDB (retains it read-only as an upgrade safety net).
 */
export async function migrateAccountIdbToRustSqlite(
  deps: IdToRustMigrationDeps,
): Promise<IdToRustMigrationOutcome> {
  const marker = migrationMarkerKey(deps.identityKey)
  if (deps.durableGet(marker) === '1') {
    return { status: 'already-migrated' }
  }

  const rustSummary = await deps.probeRustIdentity(deps.dbName, deps.identityKey)
  if (rustSummary.stored) {
    deps.durableSet(marker, '1')
    return { status: 'already-in-sqlite', txCount: rustSummary.txCount }
  }

  const legacy = await deps.exportLegacyIdbBrc38(deps.identityKey)
  if (!legacy) {
    return { status: 'no-idb-data' }
  }

  if (legacy.user?.identityKey !== deps.identityKey) {
    throw new Error('Legacy IndexedDB BRC-38 export identityKey mismatch; refusing migration')
  }
  if (legacy.sourceStorage?.chain !== deps.chain) {
    throw new Error('Legacy IndexedDB BRC-38 export chain mismatch; refusing migration')
  }

  await deps.importIntoRust(JSON.stringify(legacy))
  const staged = await deps.exportFromRust()
  assertBrc38Equivalent(legacy, staged)

  if (!deps.durableSet(marker, '1')) {
    throw new Error('Could not persist Rust SQLite migration marker in durable store')
  }

  const facts = factsOfBrc38(staged)
  return {
    status: 'migrated',
    spendableSats: facts.spendableSats,
    txCount: facts.transactionStates.length,
  }
}
