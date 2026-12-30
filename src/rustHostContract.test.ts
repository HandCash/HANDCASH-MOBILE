import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('pure-Rust Android host matches handcash-mobile-app JNI contract and Keystore separation', () => {
  const activity = fs.readFileSync(path.join(root, 'native-android/HandCashActivity.java'), 'utf8')
  const vaultSeal = fs.readFileSync(path.join(root, 'native-android/HandCashVaultSeal.java'), 'utf8')
  const deviceAuth = fs.readFileSync(path.join(root, 'native-android/HandCashDeviceAuth.java'), 'utf8')

  assert.ok(!activity.includes('com.getcapacitor'))
  assert.ok(!vaultSeal.includes('com.getcapacitor'))
  assert.ok(!deviceAuth.includes('com.getcapacitor'))

  assert.ok(activity.includes('extends GameActivity'))
  assert.ok(activity.includes('System.loadLibrary("handcash_mobile_app")'))
  assert.ok(activity.includes('nativeSetAppPaths('))
  assert.ok(activity.includes('nativeRegisterAdapters(this)'))
  assert.ok(activity.includes('nativeSetViewportInsets('))
  assert.ok(activity.includes('getFilesDir()'))
  assert.ok(activity.includes('getNoBackupFilesDir()'))
  assert.ok(activity.includes('SUSPEND_GAP_THRESHOLD_MS = 15_000L'))
  assert.ok(activity.includes('logs/handcash-mobile-crash.log'))
  assert.ok(activity.includes('maybeShowPreviousCrashLog('))

  for (const cb of [
    'getOrCreateVaultSealKey(boolean createIfMissing)',
    'deviceAuthStatusJson()',
    'deviceAuthEnroll(byte[] secret, String reason)',
    'deviceAuthUnlock(String reason)',
    'deviceAuthClear()',
    'clipboardSetText(final String text)',
    'clipboardGetText()',
    'showSoftInput(final String inputType, final boolean multiline)',
    'hideSoftInput()',
    'pickFile(final String filterName, final String[] extensions)',
    'playSfx(final String slug, final byte[] wavBytes)',
    'onActivityResult(int requestCode, int resultCode, Intent data)',
  ]) {
    assert.ok(activity.includes(cb), `HandCashActivity missing JNI callback ${cb}`)
  }

  assert.ok(vaultSeal.includes('"handcash_vault_seal_v1"'))
  assert.ok(vaultSeal.includes('"handcash_vault_seal"'))
  assert.ok(!vaultSeal.includes('"handcash_device_unlock_'))
  assert.ok(vaultSeal.includes('if (!createIfMissing)'))

  assert.ok(deviceAuth.includes('"handcash_device_unlock_v3"'))
  assert.ok(deviceAuth.includes('"handcash_device_unlock_v2"'))
  assert.ok(deviceAuth.includes('"handcash_device_unlock_v1"'))
  assert.ok(deviceAuth.includes('"handcash_device_auth"'))
  assert.ok(!deviceAuth.includes('"handcash_vault_seal_'))
})

test('pure-Rust AndroidManifest preserves io.handcash.mobile permissions, deep links, and backup policy', () => {
  const manifest = fs.readFileSync(path.join(root, 'native-android/AndroidManifest.xml'), 'utf8')
  assert.ok(manifest.includes('android:name=".HandCashActivity"'))
  assert.ok(manifest.includes('android:value="handcash_mobile_app"'))
  assert.ok(manifest.includes('android:allowBackup="false"'))
  assert.ok(manifest.includes('android:networkSecurityConfig="@xml/network_security_config"'))
  for (const perm of [
    'CAMERA',
    'RECORD_AUDIO',
    'MODIFY_AUDIO_SETTINGS',
    'USE_BIOMETRIC',
    'USE_FINGERPRINT',
    'POST_NOTIFICATIONS',
    'FOREGROUND_SERVICE',
    'FOREGROUND_SERVICE_SPECIAL_USE',
    'WAKE_LOCK',
  ]) {
    assert.ok(manifest.includes(`android.permission.${perm}`), `missing permission ${perm}`)
  }
  assert.ok(manifest.includes('android:scheme="peerpay"'))
  assert.ok(manifest.includes('android:scheme="brc29"'))
})

test('pure-Rust iOS host preserves Application Support/durable backup exclusion and Keychain service', () => {
  const host = fs.readFileSync(path.join(root, 'native-ios/HandCashMobileHost.swift'), 'utf8')
  const auth = fs.readFileSync(path.join(root, 'native-ios/HandCashDeviceAuth.swift'), 'utf8')
  assert.ok(!host.includes('import Capacitor'))
  assert.ok(!auth.includes('import Capacitor'))
  assert.ok(host.includes('.applicationSupportDirectory'))
  assert.ok(host.includes('appendingPathComponent("durable"'))
  assert.ok(host.includes('appendingPathComponent("brc39-archive"'))
  assert.ok(host.includes('isExcludedFromBackup = true'))
  assert.ok(host.includes('suspendGapThresholdMs: Int64 = 15_000'))
  assert.ok(auth.includes('"io.handcash.mobile.device-unlock"'))
  assert.ok(auth.includes('"vault-dek-v1"'))
  assert.ok(auth.includes('"handcash.deviceAuth.installed.v1"'))

  const durableStore = fs.readFileSync(path.join(root, 'native-ios/DurableStore.swift'), 'utf8')
  const durablePrompt = fs.readFileSync(path.join(root, 'native-ios/DurableStorePrompt.swift'), 'utf8')
  const iosTestScript = fs.readFileSync(path.join(root, 'scripts/test-ios-native.sh'), 'utf8')
  assert.ok(!durableStore.includes('import WebKit'), 'DurableStore.swift should remain decoupled from WebKit')
  assert.ok(durablePrompt.includes('final class DurableStorePrompt: NSObject, WKUIDelegate'))
  assert.ok(iosTestScript.includes('DurableStorePrompt.swift'))
})
