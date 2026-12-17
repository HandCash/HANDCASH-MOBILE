/**
 * Coordinates Android `releasePromptFocus` with `completeHandCashImport`.
 *
 * When an external browser (/migrate) or legacy Flutter app sends an encrypted
 * import, the approval prompt pulls HandCash Mobile forward. Once the user
 * taps Approve, shared `permissions.ts` immediately calls `releasePromptFocus`
 * (which sends HandCash Mobile behind Chrome/Flutter via `moveTaskToBack`),
 * moments before `encryptedImport.ts` finishes saving and calls
 * `openSetting('import')` + `focusWindow()`. On Android 10+ that round-trip
 * races with Background Activity Launch restrictions and can leave the user
 * stuck on the caller app instead of Settings → Import.
 *
 * Holding `releasePromptFocus` while `/completeHandCashImport` is in flight
 * keeps the wallet on screen when the import succeeds (2xx), and still returns
 * focus to the caller when the user denies or the import fails/cancels.
 */

export function isCompleteHandCashImportPath(path: string): boolean {
  const clean = path.trim().split('?', 1)[0] ?? ''
  return clean === '/completeHandCashImport' || clean === 'completeHandCashImport'
}

export type ImportFocusCoordinator = {
  noteRequest(requestId: number, method: string, path: string): void
  noteFocusWindow(): void
  requestReleasePromptFocus(): Promise<boolean>
  noteResponse(requestId: number, status: number): Promise<boolean>
  noteCancelled(requestId: number): Promise<boolean>
  reset(): void
}

export function createImportFocusCoordinator(
  release: () => Promise<boolean> | boolean,
): ImportFocusCoordinator {
  const inFlight = new Set<number>()
  let deferredRelease = false

  const flushRelease = async (): Promise<boolean> => {
    deferredRelease = false
    return Boolean(await release())
  }

  return {
    noteRequest(requestId, method, path) {
      if (method.toUpperCase() === 'POST' && isCompleteHandCashImportPath(path)) {
        inFlight.add(requestId)
      }
    },
    noteFocusWindow() {
      deferredRelease = false
    },
    async requestReleasePromptFocus() {
      if (inFlight.size > 0) {
        deferredRelease = true
        return false
      }
      return flushRelease()
    },
    async noteResponse(requestId, status) {
      if (!inFlight.delete(requestId)) return false
      if (status >= 200 && status < 300) {
        deferredRelease = false
        return false
      }
      if (deferredRelease && inFlight.size === 0) {
        return flushRelease()
      }
      return false
    },
    async noteCancelled(requestId) {
      if (!inFlight.delete(requestId)) return false
      if (deferredRelease && inFlight.size === 0) {
        return flushRelease()
      }
      return false
    },
    reset() {
      inFlight.clear()
      deferredRelease = false
    },
  }
}
