/**
 * Shared mobile host identifiers, deep-link schemes, and monotonic build-number
 * calculation used by both Android (`patch-android.mjs`) and iOS (`patch-ios.mjs`).
 */

export const MOBILE_BUNDLE_ID = 'io.handcash.mobile'

// Vendor-neutral BRC schemes the wallet claims from the OS. Must stay in step
// with `decideWalletDeepLink` in Desktop and both mobile manifests.
export const WALLET_DEEP_LINK_SCHEMES = ['peerpay', 'brc29']

/**
 * Strictly monotonic integer build code from semver (`major.minor.patch`).
 * Exceeds legacy 920 (0.1.820); supports up to 999 minors and 9,999 patches.
 */
export function computeMonotonicBuildCode(version, label = 'versionCode') {
  const parts = String(version).split('.').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`invalid semver: ${version}`)
  }
  if (parts[1] >= 1000 || parts[2] >= 10000) {
    throw new Error(`semver component out of range for ${label}: ${version}`)
  }
  return parts[0] * 10_000_000 + parts[1] * 10_000 + parts[2]
}
