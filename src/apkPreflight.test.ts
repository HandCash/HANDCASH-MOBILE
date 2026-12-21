import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const script = readFileSync(new URL('../scripts/build-apk.sh', import.meta.url), 'utf8')

test('APK checks release signing before provisioning or modifying android/', () => {
  const guard = script.indexOf('if [[ "${HANDCASH_BUILD_TYPE:-release}" != "debug" ]]')
  assert.ok(guard > script.indexOf('node "$ROOT/scripts/assert-ui-core.mjs"'))
  for (const name of ['KEYSTORE', 'STORE_PASSWORD', 'KEY_ALIAS', 'KEY_PASSWORD', 'CERT_SHA256']) {
    const check = script.indexOf(`HANDCASH_ANDROID_${name}:?`)
    assert.ok(check > guard, `${name} must be required for release`)
    for (const step of ['JDK_ROOT=', 'curl -fsSL', 'build-rust-android.sh']) {
      assert.ok(check < script.indexOf(step), `${name} must precede ${step}`)
    }
  }
})

test('APK rejects a dirty pure-Rust Desktop base before provisioning', () => {
  const preflight = script.indexOf('node "$ROOT/scripts/assert-ui-core.mjs"')
  assert.ok(preflight >= 0)
  for (const step of ['JDK_ROOT=', 'curl -fsSL', 'build-rust-android.sh']) {
    assert.ok(preflight < script.indexOf(step), `base preflight must precede ${step}`)
  }
})

test('APK builds pure-Rust library before Gradle, verifies lib presence, and rotates with v3 lineage', () => {
  const patchIdx = script.indexOf('node "$ROOT/scripts/patch-android.mjs"')
  const rustBuildIdx = script.indexOf('bash "$ROOT/scripts/build-rust-android.sh"')
  const gradleIdx = script.indexOf('./gradlew')
  const verifyIdx = script.indexOf('lib/${abi}/${LIB_FILE}')
  const rotateIdx = script.indexOf('rotateApk "$APK" "$LINEAGE"')
  assert.ok(patchIdx >= 0, 'patch-android.mjs must run')
  assert.ok(rustBuildIdx > patchIdx, 'build-rust-android.sh must run after patch-android.mjs')
  assert.ok(gradleIdx > rustBuildIdx, 'build-rust-android.sh must precede Gradle assemble')
  assert.ok(verifyIdx > gradleIdx, 'APK verification for Rust .so must follow Gradle assemble')
  assert.ok(!script.includes('unzip -l "$APK" | grep -q'), 'must not pipe unzip directly to grep -q under pipefail')
  assert.ok(script.includes('apk_entries="$(unzip -Z1 "$APK")"'), 'must capture APK entries before grep -Fxq')
  assert.ok(rotateIdx > verifyIdx, 'v3 lineage rotation must run for release APKs')
  assert.ok(script.includes('signing-lineage.bin'))
  assert.ok(!script.includes('capacitor sync'))
})

test('build-rust-android.sh defaults to handcash-mobile-app, keeps FFI support, and enforces 16 KB alignment', () => {
  const rustScript = readFileSync(new URL('../scripts/build-rust-android.sh', import.meta.url), 'utf8')
  assert.ok(rustScript.includes('RUST_MOBILE_PACKAGE:-handcash-mobile-app'))
  assert.ok(rustScript.includes('libhandcash_mobile_app.so'))
  assert.ok(rustScript.includes('handcash-mobile-ffi'))
  assert.ok(rustScript.includes('aarch64-linux-android'))
  assert.ok(rustScript.includes('cargo-ndk'))
  assert.ok(rustScript.includes('ANDROID_NDK_HOME'))
  assert.ok(rustScript.includes('max-page-size=16384'))
  assert.ok(rustScript.includes('--platform'))
  assert.ok(rustScript.includes('--profile mobile-release'))
  assert.ok(rustScript.includes('Expected non-empty $so_path'))
})
