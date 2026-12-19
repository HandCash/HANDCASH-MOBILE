import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export interface HandCashRustNativePlugin {
  status(): Promise<{ available: boolean; error?: string }>
  invoke(args: { method: string; paramsJson: string }): Promise<{ envelope: string }>
  lifecycle(args: { event: 'pause' | 'resume' | 'online' | 'low_memory' }): Promise<{
    available?: boolean
    envelope?: string
  }>
  addListener(
    eventName: 'rustEvent',
    listenerFunc: (event: { v?: number; type?: string; payload?: unknown }) => void,
  ): Promise<PluginListenerHandle>
}

const NativeRustPlugin = registerPlugin<HandCashRustNativePlugin>('HandCashRust')

export type RustEnginePatch = {
  accountId: string
  generation: number
  seq: number
  dirty: {
    balance: boolean
    items: boolean
    activity: boolean
    sync: boolean
  }
  balance: {
    spendableSats: number
    pendingChangeSats: number
    displayedSats: number
    spendableUtxoCount: number
    itemCount: number
  } | null
}

function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)))
  }
  return btoa(bin)
}

function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function parseEnvelope<T>(raw: string, method: string): T {
  let parsed: { ok?: boolean; result?: T; error?: string }
  try {
    parsed = JSON.parse(raw) as { ok?: boolean; result?: T; error?: string }
  } catch {
    throw new Error(`HandCashRust.${method} returned invalid JSON`)
  }
  if (parsed.ok !== true) {
    throw new Error(parsed.error || `HandCashRust.${method} failed`)
  }
  return parsed.result as T
}

export interface RustMobileBridge {
  status(): Promise<{ available: boolean; error?: string }>
  invoke<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
  notifyLifecycle(event: 'pause' | 'resume' | 'online' | 'low_memory'): Promise<void>
  vaultOpenError(): Promise<string | null>
  toolboxDb: {
    call<T = unknown>(dbName: string, op: string, params?: Record<string, unknown>): Promise<T>
  }
  engine: {
    status(): Promise<Record<string, unknown>>
    activateAccount(accountId: string): Promise<{
      accountId: string
      generation: number
      balance: NonNullable<RustEnginePatch['balance']>
    }>
    lock(): Promise<boolean>
    importBrc38(
      accountId: string,
      generation: number,
      json: string,
    ): Promise<{
      transactions: number
      utxos: number
      items: number
      blobsWritten: number
      skippedRetiredProofReqs: number
    }>
    exportBrc38(accountId: string, generation: number): Promise<string>
    readBalance(
      accountId: string,
      generation: number,
    ): Promise<NonNullable<RustEnginePatch['balance']>>
    readItemsPage(args: {
      accountId: string
      generation: number
      basket?: string
      cursor?: [number, string] | null
      limit?: number
    }): Promise<{ items: unknown[]; nextCursor: [number, string] | null; total: number }>
    readActivityPage(args: {
      accountId: string
      generation: number
      cursor?: [number, string] | null
      limit?: number
    }): Promise<{ rows: unknown[]; nextCursor: [number, string] | null; total: number }>
    encryptBrc39(json: string, password: string): Promise<Uint8Array>
    decryptBrc39(bytes: Uint8Array, password: string): Promise<string>
    hydrateInputs(args: {
      accountId: string
      generation: number
      txids: string[]
      allowRaw?: boolean
    }): Promise<{
      found: Record<string, { kind: 'beef' | 'raw_tx'; bytesBase64: string; fromCache: boolean }>
      missing: string[]
    }>
    verifyBeef(args: {
      accountId: string
      generation: number
      beefBytes?: Uint8Array
      beefBase64?: string
      subjectTxid?: string
    }): Promise<{
      valid: boolean
      subjectTxid: string | null
      txCount: number
      bumpCount: number
      error: string | null
    }>
    verifyBrc150(args: {
      accountId: string
      generation: number
      tipOutpoint: string
      expectedOrigin?: string
      beefBytes?: Uint8Array
      beefBase64?: string
    }): Promise<
      | {
          status: 'proven'
          originOutpoint: string
          tipOutpoint: string
          path: string[]
          contentType: string
          name?: string | null
          issuer?: string | null
        }
      | {
          status: 'unproven'
          reason: string
          missingTxid?: string | null
        }
    >
    syncHeaders(accountId: string, generation: number): Promise<{ tipHeight: number | null }>
    runProofPoll(
      accountId: string,
      generation: number,
    ): Promise<{ tipHeight: number | null; broadcastsAccepted: number; proofsSettled: number }>
    runBrc150Pass(accountId: string, generation: number, maxItems?: number): Promise<{ provenCount: number }>
    sealDeltaSegment(
      accountId: string,
      generation: number,
    ): Promise<{
      segmentId: string
      rootHash: string
      factCount: number
      sealedAtMs: number
      uploadedAtMs: number | null
    } | null>
    onPatch(handler: (patch: RustEnginePatch) => void): () => void
  }
}

export function createRustMobileBridge(
  plugin: HandCashRustNativePlugin = NativeRustPlugin,
): RustMobileBridge {
  const patchListeners = new Set<(patch: RustEnginePatch) => void>()
  let nativeListenerStarted = false

  const ensureNativeListener = () => {
    if (nativeListenerStarted) return
    nativeListenerStarted = true
    void plugin
      .addListener('rustEvent', (ev) => {
        if (ev?.type !== 'enginePatch' || !ev.payload) return
        const patch = ev.payload as RustEnginePatch
        for (const listener of patchListeners) {
          try {
            listener(patch)
          } catch {
            /* isolate listener errors */
          }
        }
      })
      .catch(() => {
        nativeListenerStarted = false
      })
  }

  const invoke = async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> => {
    const { envelope } = await plugin.invoke({
      method,
      paramsJson: JSON.stringify(params),
    })
    return parseEnvelope<T>(envelope, method)
  }

  return {
    status: async () => {
      try {
        return await plugin.status()
      } catch (err) {
        return {
          available: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
    invoke,
    notifyLifecycle: async (event) => {
      try {
        await plugin.lifecycle({ event })
      } catch {
        // Native runtime may not be bundled in TS-only builds.
      }
    },
    vaultOpenError: async () => {
      const res = await invoke<string | null>('durable.vaultOpenError', {})
      return typeof res === 'string' && res.length > 0 ? res : null
    },
    toolboxDb: {
      call: <T = unknown>(dbName: string, op: string, params?: Record<string, unknown>) =>
        invoke<T>('toolboxDb.call', { dbName, op, params: params ?? {} }),
    },
    engine: {
      status: () => invoke<Record<string, unknown>>('engine.status', {}),
      activateAccount: (accountId) => invoke('engine.activateAccount', { accountId }),
      lock: async () => {
        const res = await invoke<{ ok?: boolean }>('engine.lock', {})
        return res?.ok !== false
      },
      importBrc38: (accountId, generation, json) =>
        invoke('engine.importBrc38', { accountId, generation, json }),
      exportBrc38: async (accountId, generation) => {
        const res = await invoke<{ json: string }>('engine.exportBrc38', { accountId, generation })
        return res.json
      },
      readBalance: (accountId, generation) =>
        invoke('engine.readBalance', { accountId, generation }),
      readItemsPage: (args) => invoke('engine.readItemsPage', args),
      readActivityPage: (args) => invoke('engine.readActivityPage', args),
      encryptBrc39: async (json, password) => {
        const res = await invoke<{ bytesBase64: string }>('engine.encryptBrc39', {
          json,
          password,
        })
        return base64ToBytes(res.bytesBase64)
      },
      decryptBrc39: async (bytes, password) => {
        const res = await invoke<{ json: string }>('engine.decryptBrc39', {
          bytesBase64: bytesToBase64(bytes),
          password,
        })
        return res.json
      },
      hydrateInputs: (args) => invoke('engine.hydrateInputs', args),
      verifyBeef: (args) =>
        invoke('engine.verifyBeef', {
          accountId: args.accountId,
          generation: args.generation,
          ...(args.subjectTxid ? { subjectTxid: args.subjectTxid } : {}),
          ...(args.beefBase64
            ? { beefBase64: args.beefBase64 }
            : args.beefBytes
              ? { beefBase64: bytesToBase64(args.beefBytes) }
              : {}),
        }),
      verifyBrc150: (args) =>
        invoke('engine.verifyBrc150', {
          accountId: args.accountId,
          generation: args.generation,
          tipOutpoint: args.tipOutpoint,
          ...(args.expectedOrigin ? { expectedOrigin: args.expectedOrigin } : {}),
          ...(args.beefBase64
            ? { beefBase64: args.beefBase64 }
            : args.beefBytes
              ? { beefBase64: bytesToBase64(args.beefBytes) }
              : {}),
        }),
      syncHeaders: async (accountId, generation) => {
        const res = await invoke<{ tipHeight: number | null }>('engine.syncHeaders', {
          accountId,
          generation,
        })
        return { tipHeight: res.tipHeight ?? null }
      },
      runProofPoll: (accountId, generation) =>
        invoke('engine.runProofPoll', { accountId, generation }),
      runBrc150Pass: async (accountId, generation, maxItems = 5) => {
        const res = await invoke<{ proven?: number; provenCount?: number }>('engine.runBrc150Pass', {
          accountId,
          generation,
          maxItems,
        })
        return { provenCount: res.provenCount ?? res.proven ?? 0 }
      },
      sealDeltaSegment: (accountId, generation) =>
        invoke('engine.sealDeltaSegment', { accountId, generation }),
      onPatch: (handler) => {
        ensureNativeListener()
        patchListeners.add(handler)
        return () => {
          patchListeners.delete(handler)
        }
      },
    },
  }
}

let sharedBridge: RustMobileBridge | null = null

export function getRustMobileBridge(): RustMobileBridge | null {
  if (!Capacitor.isNativePlatform()) return null
  if (!sharedBridge) {
    sharedBridge = createRustMobileBridge(NativeRustPlugin)
  }
  return sharedBridge
}

export async function notifyRustLifecycle(
  event: 'pause' | 'resume' | 'online' | 'low_memory',
): Promise<void> {
  const bridge = getRustMobileBridge()
  if (!bridge) return
  await bridge.notifyLifecycle(event)
}

/**
 * Probe `HandCashRust.status()` and, if the native `.so`/`.xcframework` is bundled,
 * attach `toolboxDb` and `engine` onto `window.handcash` so `StorageRustSqlite` and
 * `rustEngineBridge` activate transparently.
 */
export async function attachRustMobileRuntimeIfAvailable(
  target: Record<string, unknown>,
): Promise<boolean> {
  const bridge = getRustMobileBridge()
  if (!bridge) return false
  const st = await bridge.status()
  if (!st.available) {
    console.info('[rust-mobile] native runtime not bundled; staying on JS engine:', st.error ?? 'unavailable')
    return false
  }
  target.toolboxDb = bridge.toolboxDb
  target.engine = bridge.engine
  target.vaultOpenError = async () => {
    try {
      return await bridge.vaultOpenError()
    } catch {
      return null
    }
  }
  console.info('[rust-mobile] attached headless Rust SQLite WAL + WalletEngine bridge')
  return true
}
