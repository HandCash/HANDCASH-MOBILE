#!/usr/bin/env node
/**
 * Sync pure-Rust Android host sources, manifest, resources, signing config, and
 * version into `android/` before Gradle assembly.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const androidRoot = path.join(mobileRoot, 'android')
const manifestPath = path.join(androidRoot, 'app/src/main/AndroidManifest.xml')
const gradlePath = path.join(androidRoot, 'app/build.gradle')
const nativeRoot = path.join(mobileRoot, 'native-android')
const keystorePath = path.join(nativeRoot, 'handcash-lab.keystore')
const rulesPath = path.join(androidRoot, 'app/src/main/res/xml/data_extraction_rules.xml')
const networkSecurityPath = path.join(androidRoot, 'app/src/main/res/xml/network_security_config.xml')
const FGS_SUBTYPE =
  'Self-custody wallet: answers local BRC-100 wallet requests from other apps on 127.0.0.1 while unlocked'

function die(msg) {
  console.error(`[patch-android] ${msg}`)
  process.exit(1)
}

function read(p) {
  if (!fs.existsSync(p)) die(`missing ${p}`)
  return fs.readFileSync(p, 'utf8')
}

function write(p, src) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, src)
}

export function computeVersionCode(version) {
  const parts = String(version).split('.').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`invalid semver: ${version}`)
  }
  if (parts[1] >= 1000 || parts[2] >= 10000) {
    throw new Error(`semver component out of range for versionCode: ${version}`)
  }
  // Strictly monotonic and > legacy 920 (0.1.820); supports up to 999 minors and 9,999 patches.
  return parts[0] * 10_000_000 + parts[1] * 10_000 + parts[2]
}

export function patchManifest(src) {
  let m = src
  if (!m.includes('android.permission.CAMERA')) {
    m = m.replace(
      /<manifest([^>]*)>/,
      `<manifest$1>
    <uses-permission android:name="android.permission.CAMERA" />
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />`,
    )
  }
  if (!m.includes('android.permission.RECORD_AUDIO')) {
    m = m.replace(
      /(<uses-permission android:name="android.permission.CAMERA" \/>)/,
      `$1
    <uses-permission android:name="android.permission.RECORD_AUDIO" />
    <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />`,
    )
  }
  if (!m.includes('USE_BIOMETRIC')) {
    m = m.replace(
      /(<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" \/>)/,
      `$1
    <uses-permission android:name="android.permission.USE_BIOMETRIC" />
    <uses-permission android:name="android.permission.USE_FINGERPRINT" />`,
    )
  }
  if (!m.includes('android.permission.FOREGROUND_SERVICE"')) {
    m = m.replace(
      /(<uses-permission android:name="android.permission.USE_FINGERPRINT" \/>)/,
      `$1
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_SPECIAL_USE" />
    <uses-permission android:name="android.permission.WAKE_LOCK" />`,
    )
  }
  m = m.replace(
    'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
    'android.permission.FOREGROUND_SERVICE_SPECIAL_USE',
  )
  if (!m.includes('REQUEST_IGNORE_BATTERY_OPTIMIZATIONS')) {
    m = m.replace(
      /<manifest([^>]*)>/,
      `<manifest$1>
    <uses-permission android:name="android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" />`,
    )
  }
  if (!m.includes('USE_FULL_SCREEN_INTENT')) {
    m = m.replace(
      /(<uses-permission android:name="android.permission.POST_NOTIFICATIONS" \/>)/,
      `$1
    <uses-permission android:name="android.permission.USE_FULL_SCREEN_INTENT" />`,
    )
  }
  m = m.replace(/\s+<usesCleartextTraffic="true"/g, '')
  m = m.replace(/\s+android:usesCleartextTraffic="true"/g, '')
  if (!m.includes('android:networkSecurityConfig=')) {
    m = m.replace(/<application/, '<application android:networkSecurityConfig="@xml/network_security_config"')
  }
  for (const scheme of ['peerpay', 'brc29']) {
    if (m.includes(`android:scheme="${scheme}"`)) continue
    m = m.replace(
      /(\s*)<\/activity>/,
      `$1    <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="${scheme}" />
            </intent-filter>
$1</activity>`,
    )
  }
  if (!m.includes('android:allowBackup="false"')) {
    m = m.replace(/android:allowBackup="true"/, 'android:allowBackup="false"')
  }
  if (!m.includes('fullBackupContent')) {
    m = m.replace(
      /android:allowBackup="false"/,
      'android:allowBackup="false"\n        android:fullBackupContent="false"\n        android:dataExtractionRules="@xml/data_extraction_rules"',
    )
  }
  if (m.includes('FOREGROUND_SERVICE_SPECIAL_USE') && !m.includes('PROPERTY_SPECIAL_USE_FGS_SUBTYPE') && m.includes('AndroidForegroundService')) {
    m = m.replace(
      /(android:name="[^"]*AndroidForegroundService"[^>]*?)android:foregroundServiceType="dataSync"\s*\/>/,
      `$1android:foregroundServiceType="specialUse">
            <property android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" android:value="${FGS_SUBTYPE}" />
        </service>`,
    )
  }
  return m
}

export function patchGradle(src, version, versionCode) {
  let g = src
  g = g.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
  g = g.replace(/versionName\s+['"][^'"]+['"]/, `versionName "${version}"`)

  if (!g.includes('androidx.games:games-activity')) {
    g = g.replace(
      /dependencies\s*\{\n/,
      `dependencies {
    implementation 'androidx.games:games-activity:4.4.0'
`,
    )
  }
  if (!g.includes('androidx.biometric:biometric')) {
    g = g.replace(
      /dependencies\s*\{\n/,
      `dependencies {
    implementation 'androidx.biometric:biometric:1.1.0'
`,
    )
  }
  if (!g.includes('androidx.appcompat:appcompat')) {
    g = g.replace(
      /dependencies\s*\{\n/,
      `dependencies {
    implementation 'androidx.appcompat:appcompat:1.7.0'
`,
    )
  }
  if (!g.includes('buildConfig true')) {
    g = g.replace(
      /android \{\n/,
      `android {
    buildFeatures {
        prefab true
        buildConfig true
    }
`,
    )
  }
  if (!g.includes('handcashRelease')) {
    const labBlock = fs.existsSync(keystorePath)
      ? `
        lab {
            storeFile file("../../native-android/handcash-lab.keystore")
            storePassword "android"
            keyAlias "androiddebugkey"
            keyPassword "android"
        }`
      : ''
    g = g.replace(
      /android \{\n/,
      `android {
    signingConfigs {${labBlock}
        handcashRelease {
            def keyPath = System.getenv("HANDCASH_ANDROID_KEYSTORE")
            if (keyPath) storeFile file(keyPath)
            storePassword System.getenv("HANDCASH_ANDROID_STORE_PASSWORD")
            keyAlias System.getenv("HANDCASH_ANDROID_KEY_ALIAS")
            keyPassword System.getenv("HANDCASH_ANDROID_KEY_PASSWORD")
        }
    }
`,
    )
    if (fs.existsSync(keystorePath)) {
      g = g.replace(/debug\s*\{/, `debug {
            signingConfig signingConfigs.lab`)
    }
    g = g.replace(
      /release\s*\{/,
      `release {
            signingConfig signingConfigs.handcashRelease
            debuggable false`,
    )
  }
  return g
}

function ensureXmlDefaults() {
  const rulesTemplate = path.join(nativeRoot, 'res/xml/data_extraction_rules.xml')
  if (fs.existsSync(rulesTemplate)) write(rulesPath, read(rulesTemplate))
  const netTemplate = path.join(nativeRoot, 'res/xml/network_security_config.xml')
  if (fs.existsSync(netTemplate)) write(networkSecurityPath, read(netTemplate))
}

function ensureLabKeystore() {
  if (fs.existsSync(keystorePath)) return true
  const fromEnv = process.env.HANDCASH_ANDROID_LAB_KEYSTORE?.trim()
  if (fromEnv && fs.existsSync(fromEnv)) {
    fs.copyFileSync(fromEnv, keystorePath)
    return true
  }
  return false
}

function main() {
  const mobilePkg = JSON.parse(read(path.join(mobileRoot, 'package.json')))
  const version = mobilePkg.version
  const versionCode = computeVersionCode(version)
  const hasKeystore = ensureLabKeystore()

  const nativeManifest = path.join(nativeRoot, 'AndroidManifest.xml')
  if (fs.existsSync(nativeManifest)) {
    write(manifestPath, patchManifest(read(nativeManifest)))
  } else {
    write(manifestPath, patchManifest(read(manifestPath)))
  }
  write(gradlePath, patchGradle(read(gradlePath), version, versionCode))
  ensureXmlDefaults()

  const nativeDst = path.join(androidRoot, 'app/src/main/java/io/handcash/mobile')
  fs.mkdirSync(nativeDst, { recursive: true })
  // Remove retired Capacitor Java files from persistent android/ build trees.
  for (const name of fs.readdirSync(nativeDst)) {
    if (name.endsWith('.java') && !fs.existsSync(path.join(nativeRoot, name))) {
      fs.rmSync(path.join(nativeDst, name), { force: true })
    }
  }
  for (const name of fs.readdirSync(nativeRoot)) {
    if (!name.endsWith('.java')) continue
    fs.copyFileSync(path.join(nativeRoot, name), path.join(nativeDst, name))
  }

  const resSrc = path.join(nativeRoot, 'res')
  const resDst = path.join(androidRoot, 'app/src/main/res')
  if (fs.existsSync(resSrc)) {
    fs.mkdirSync(resDst, { recursive: true })
    fs.cpSync(resSrc, resDst, { recursive: true })
  }

  console.log(`[patch-android] ok v${version} (${versionCode}) keystore=${hasKeystore ? 'lab' : 'local-debug'}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
