import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createRustMobileBridge,
  type HandCashRustNativePlugin,
  type RustEnginePatch,
} from './rustEngineNative.ts'

const here = path.dirname(fileURLToPath(import.meta.url))

function makeFakePlugin(opts?: { available?: boolean }) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const lifecycleEvents: string[] = []
  let eventListener: ((ev: { v?: number; type?: string; payload?: unknown }) => void) | null = null

  const plugin: HandCashRustNativePlugin = {
    status: async () =>
      opts?.available === false
        ? { available: false, error: 'libhandcash_mobile.so not bundled' }
        : { available: true },
    invoke: async ({ method, paramsJson }) => {
      const params = JSON.parse(paramsJson) as Record<string, unknown>
      calls.push({ method, params })
      if (method === 'toolboxDb.call') {
        return { envelope: JSON.stringify({ ok: true, result: { stored: true, txCount: 7 } }) }
      }
      if (method === 'engine.activateAccount') {
        return {
          envelope: JSON.stringify({
            ok: true,
            result: {
              accountId: params.accountId,
              generation: 3,
              balance: {
                spendableSats: 50000,
                pendingChangeSats: 0,
                displayedSats: 50000,
                spendableUtxoCount: 2,
                itemCount: 1,
              },
            },
          }),
        }
      }
      if (method === 'engine.encryptBrc39') {
        return {
          envelope: JSON.stringify({
            ok: true,
            result: { bytesBase64: btoa('encrypted-brc39') },
          }),
        }
      }
      if (method === 'engine.decryptBrc39') {
        return {
          envelope: JSON.stringify({
            ok: true,
            result: { json: atob(String(params.bytesBase64)) },
          }),
        }
      }
      if (method === 'engine.verifyBeef') {
        return {
          envelope: JSON.stringify({
            ok: true,
            result: {
              valid: true,
              subjectTxid: params.subjectTxid ?? 'aa'.repeat(32),
              txCount: 1,
              bumpCount: 1,
              error: null,
            },
          }),
        }
      }
      if (method === 'engine.status') {
        return { envelope: JSON.stringify({ ok: true, result: { ready: true } }) }
      }
      if (method === 'engine.lock') {
        return { envelope: JSON.stringify({ ok: true, result: { ok: true } }) }
      }
      if (method === 'engine.syncHeaders') {
        return { envelope: JSON.stringify({ ok: true, result: { tipHeight: 900001 } }) }
      }
      if (method === 'engine.runBrc150Pass') {
        return { envelope: JSON.stringify({ ok: true, result: { proven: 3 } }) }
      }
      if (method === 'durable.vaultOpenError') {
        return { envelope: JSON.stringify({ ok: true, result: 'keyring locked' }) }
      }
      if (method === 'engine.failTest') {
        return {
          envelope: JSON.stringify({ ok: false, error: 'stale generation' }),
        }
      }
      return { envelope: JSON.stringify({ ok: true, result: { ok: true } }) }
    },
    lifecycle: async ({ event }) => {
      lifecycleEvents.push(event)
      return { envelope: JSON.stringify({ ok: true, result: { gapDetected: event !== 'pause' } }) }
    },
    addListener: async (_eventName, fn) => {
      eventListener = fn
      return { remove: async () => {} }
    },
  }

  return {
    plugin,
    calls,
    lifecycleEvents,
    emit: (ev: { v?: number; type?: string; payload?: unknown }) => eventListener?.(ev),
  }
}

test('dispatches toolboxDb.call and engine methods with binary base64 round-trips', async () => {
  const fake = makeFakePlugin()
  const bridge = createRustMobileBridge(fake.plugin)

  assert.deepEqual(await bridge.status(), { available: true })

  const summary = await bridge.toolboxDb.call<{ stored: boolean; txCount: number }>(
    'wallet-toolbox-mainnet',
    'identitySummary',
    { identityKey: '02abc' },
  )
  assert.deepEqual(summary, { stored: true, txCount: 7 })
  assert.deepEqual(fake.calls[0], {
    method: 'toolboxDb.call',
    params: {
      dbName: 'wallet-toolbox-mainnet',
      op: 'identitySummary',
      params: { identityKey: '02abc' },
    },
  })

  const act = await bridge.engine.activateAccount('acct-1')
  assert.equal(act.generation, 3)
  assert.equal(act.balance.spendableSats, 50000)

  const cipher = await bridge.engine.encryptBrc39('{"brc":38}', 'pw')
  assert.ok(cipher instanceof Uint8Array)
  assert.equal(new TextDecoder().decode(cipher), 'encrypted-brc39')

  const plain = await bridge.engine.decryptBrc39(new TextEncoder().encode('{"ok":1}'), 'pw')
  assert.equal(plain, '{"ok":1}')

  const verified = await bridge.engine.verifyBeef({
    accountId: 'acct-1',
    generation: 3,
    beefBytes: new Uint8Array([1, 2, 3, 4]),
    subjectTxid: 'bb'.repeat(32),
  })
  assert.equal(verified.valid, true)
  assert.equal(fake.calls.at(-1)?.params.beefBase64, btoa(String.fromCharCode(1, 2, 3, 4)))

  assert.deepEqual(await bridge.engine.status(), { ready: true })
  assert.equal(await bridge.engine.lock(), true)
  assert.deepEqual(await bridge.engine.syncHeaders('acct-1', 3), { tipHeight: 900001 })
  assert.deepEqual(await bridge.engine.runBrc150Pass('acct-1', 3, 5), { provenCount: 3 })
  assert.equal(await bridge.vaultOpenError(), 'keyring locked')
})

test('delivers coalesced rustEvent enginePatch updates and supports unsubscribe', () => {
  const fake = makeFakePlugin()
  const bridge = createRustMobileBridge(fake.plugin)
  const seen: RustEnginePatch[] = []
  const unsub = bridge.engine.onPatch((p) => seen.push(p))

  const patch: RustEnginePatch = {
    accountId: 'acct-1',
    generation: 3,
    seq: 1,
    dirty: { balance: true, items: false, activity: true, sync: false },
    balance: {
      spendableSats: 1234,
      pendingChangeSats: 0,
      displayedSats: 1234,
      spendableUtxoCount: 1,
      itemCount: 0,
    },
  }
  fake.emit({ v: 1, type: 'enginePatch', payload: patch })
  fake.emit({ v: 1, type: 'ignoredEvent', payload: {} })
  assert.deepEqual(seen, [patch])

  unsub()
  fake.emit({ v: 1, type: 'enginePatch', payload: { ...patch, seq: 2 } })
  assert.equal(seen.length, 1)
})

test('rejects error envelopes fail-closed and forwards lifecycle events', async () => {
  const fake = makeFakePlugin()
  const bridge = createRustMobileBridge(fake.plugin)

  await assert.rejects(() => bridge.invoke('engine.failTest'), /stale generation/)

  await bridge.notifyLifecycle('pause')
  await bridge.notifyLifecycle('resume')
  await bridge.notifyLifecycle('online')
  assert.deepEqual(fake.lifecycleEvents, ['pause', 'resume', 'online'])
})

test('registers HandCashRustPlugin on both Android and iOS without altering DeviceAuth aliases', () => {
  const root = path.resolve(here, '..')
  const mainActivity = fs.readFileSync(path.join(root, 'native-android/MainActivity.java'), 'utf8')
  const rustJava = fs.readFileSync(path.join(root, 'native-android/HandCashRustPlugin.java'), 'utf8')
  const iosVc = fs.readFileSync(path.join(root, 'native-ios/HandCashBridgeViewController.swift'), 'utf8')
  const rustSwift = fs.readFileSync(path.join(root, 'native-ios/HandCashRustPlugin.swift'), 'utf8')

  const deviceAuthJava = fs.readFileSync(path.join(root, 'native-android/DeviceAuthPlugin.java'), 'utf8')
  const deviceAuthSwift = fs.readFileSync(path.join(root, 'native-ios/DeviceAuthPlugin.swift'), 'utf8')

  assert.ok(mainActivity.includes('registerPlugin(HandCashRustPlugin.class)'))
  assert.ok(rustJava.includes('"handcash_vault_seal_v1"'))
  assert.ok(!rustJava.includes('"handcash_device_unlock_'))
  assert.ok(rustJava.includes('getFilesDir()'))
  assert.ok(rustJava.includes('getNoBackupFilesDir()'))
  assert.ok(deviceAuthJava.includes('"handcash_device_unlock_v3"'))

  assert.ok(iosVc.includes('registerPluginInstance(HandCashRustPlugin())'))
  assert.ok(rustSwift.includes('isExcludedFromBackup = true'))
  assert.ok(rustSwift.includes('applicationSupportDirectory'))
  assert.ok(!rustSwift.includes('"io.handcash.mobile.device-unlock"'))
  assert.ok(deviceAuthSwift.includes('"io.handcash.mobile.device-unlock"'))
})
