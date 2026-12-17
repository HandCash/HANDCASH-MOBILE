import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const script = readFileSync(new URL('../scripts/build-apk.sh', import.meta.url), 'utf8')

test('APK checks release signing before provisioning or replacing dependencies', () => {
  const guard = script.indexOf('if [[ "${HANDCASH_BUILD_TYPE:-release}" != "debug" ]]')
  assert.ok(guard > script.indexOf('node "$ROOT/scripts/assert-ui-core.mjs"'))
  for (const name of ['KEYSTORE', 'STORE_PASSWORD', 'KEY_ALIAS', 'KEY_PASSWORD', 'CERT_SHA256']) {
    const check = script.indexOf(`HANDCASH_ANDROID_${name}:?`)
    assert.ok(check > guard, `${name} must be required for release`)
    for (const step of ['JDK_ROOT=', 'curl -fsSL', 'npm ci', 'npm run build']) {
      assert.ok(check < script.indexOf(step), `${name} must precede ${step}`)
    }
  }
})

test('APK rejects a dirty shared core before provisioning or replacing dependencies', () => {
  const preflight = script.indexOf('node "$ROOT/scripts/assert-ui-core.mjs"')
  assert.ok(preflight >= 0)
  for (const step of ['JDK_ROOT=', 'curl -fsSL', 'npm ci', 'npm run build']) {
    assert.ok(preflight < script.indexOf(step), `core preflight must precede ${step}`)
  }
})

test('APK builds Rust libhandcash_mobile.so before Gradle and fails closed if missing from APK', () => {
  const patchIdx = script.indexOf('node "$ROOT/scripts/patch-android.mjs"')
  const rustBuildIdx = script.indexOf('bash "$ROOT/scripts/build-rust-android.sh"')
  const gradleIdx = script.indexOf('./gradlew')
  const verifyIdx = script.indexOf('lib/${abi}/libhandcash_mobile.so')
  assert.ok(patchIdx >= 0, 'patch-android.mjs must run')
  assert.ok(rustBuildIdx > patchIdx, 'build-rust-android.sh must run after patch-android.mjs')
  assert.ok(gradleIdx > rustBuildIdx, 'build-rust-android.sh must precede Gradle assemble')
  assert.ok(verifyIdx > gradleIdx, 'APK verification for libhandcash_mobile.so must follow Gradle assemble')
  assert.ok(script.includes('ndk;${HANDCASH_ANDROID_NDK_VERSION}'), 'build-apk.sh must provision Android NDK')
  assert.ok(script.includes('refusing silent TypeScript-engine fallback'))
})

test('build-rust-android.sh enforces NDK r27+, aarch64-linux-android, cargo-ndk, and 16 KB alignment', () => {
  const rustScript = readFileSync(new URL('../scripts/build-rust-android.sh', import.meta.url), 'utf8')
  assert.ok(rustScript.includes('crates/handcash-mobile-ffi/Cargo.toml'))
  assert.ok(rustScript.includes('aarch64-linux-android'))
  assert.ok(rustScript.includes('cargo-ndk'))
  assert.ok(rustScript.includes('ANDROID_NDK_HOME'))
  assert.ok(rustScript.includes('max-page-size=16384'))
  assert.ok(rustScript.includes('--platform'))
  assert.ok(rustScript.includes('--profile mobile-release'))
  assert.ok(rustScript.includes('Expected non-empty $so_path'))
})
