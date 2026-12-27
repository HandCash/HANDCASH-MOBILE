import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const workflow = readFileSync(new URL('../.github/workflows/release-apk.yml', import.meta.url), 'utf8')
const publishGuard = "if: (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')) || inputs.publish == true"

test('manual APK builds default to artifacts only, even when dispatched on a tag', () => {
  assert.match(workflow, /publish:\s+description:.*\s+required: false\s+type: boolean\s+default: false/)
  assert.equal(workflow.split(publishGuard).length - 1, 2)
  for (const name of ['Ensure GitHub Release exists', 'Upload APK and metadata']) {
    assert.ok(workflow.includes(`- name: ${name}\n        ${publishGuard}`))
  }
})

test('signed APKs retain their checksum and shared-core provenance without publication', () => {
  const artifactStep = workflow.split('- name: Keep signed APK and provenance as workflow artifacts')[1]!.split('- name: Ensure GitHub Release exists')[0]!
  assert.ok(artifactStep.includes('uses: actions/upload-artifact@v4'))
  assert.ok(!artifactStep.includes('if:'))
  for (const suffix of ['*.apk', '*.sha256', '*.ui-core-pin.json']) {
    assert.ok(artifactStep.includes(`HANDCASH-MOBILE/artifacts/${suffix}`))
  }
  assert.ok(artifactStep.includes('if-no-files-found: error'))
})

test('release APK workflow provisions Rust aarch64 target, cargo-ndk, and Android NDK before build-apk.sh', () => {
  const rustIdx = workflow.indexOf('uses: dtolnay/rust-toolchain@stable')
  const targetIdx = workflow.indexOf('targets: aarch64-linux-android')
  const cargoNdkIdx = workflow.indexOf('cargo install cargo-ndk --locked')
  const ndkIdx = workflow.indexOf('- name: Ensure Android NDK')
  const buildIdx = workflow.indexOf('run: bash scripts/build-apk.sh')
  assert.ok(rustIdx >= 0, 'release workflow must set up Rust toolchain')
  assert.ok(targetIdx > rustIdx, 'Rust setup must include aarch64-linux-android target')
  assert.ok(cargoNdkIdx > targetIdx, 'release workflow must install cargo-ndk')
  assert.ok(ndkIdx > cargoNdkIdx, 'release workflow must ensure Android NDK')
  assert.ok(buildIdx > ndkIdx, 'Rust/NDK provisioning must precede build-apk.sh')
  assert.ok(workflow.includes('ANDROID_NDK_HOME: ${{ env.ANDROID_NDK_HOME }}'))
  assert.ok(workflow.includes('HANDCASH_DESKTOP_DIR: ${{ github.workspace }}/HANDCASH-DESKTOP'))
  assert.ok(workflow.includes('HANDCASH_ANDROID_ABIS: arm64-v8a'))
})

test('release APK workflow caches Gradle packages and wrapper before build-apk.sh', () => {
  const gradleCacheIdx = workflow.indexOf('- name: Cache Gradle packages and wrapper')
  const buildIdx = workflow.indexOf('run: bash scripts/build-apk.sh')
  assert.ok(gradleCacheIdx >= 0, 'release workflow must cache Gradle')
  assert.ok(buildIdx > gradleCacheIdx, 'Gradle cache must precede build-apk.sh')
  const cacheStep = workflow.slice(gradleCacheIdx, buildIdx)
  assert.ok(cacheStep.includes('~/.gradle/caches'))
  assert.ok(cacheStep.includes('~/.gradle/wrapper'))
})

test('CI workflow runs on nightly branch pushes', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.match(ci, /branches:\s*\[master,\s*main,\s*nightly\]/)
})

test('nightly APK workflow signs with production lineage and publishes rolling prerelease (never latest)', () => {
  const nightly = readFileSync(new URL('../.github/workflows/nightly-apk.yml', import.meta.url), 'utf8')
  assert.match(nightly, /push:\s+branches:\s*\[nightly\]/)
  assert.ok(nightly.includes('workflow_dispatch:'))
  assert.ok(nightly.includes('ref: ${{ github.sha }}'))
  assert.ok(nightly.includes('HANDCASH_ANDROID_KEYSTORE_BASE64'))
  assert.ok(nightly.includes('HANDCASH_ANDROID_NEXT_KEYSTORE_BASE64'))
  assert.ok(nightly.includes('run: bash scripts/build-apk.sh'))
  assert.ok(nightly.includes('tag=nightly'))
  assert.ok(nightly.includes('--prerelease'))
  assert.ok(nightly.includes('--latest=false'))
  assert.ok(!/\s--latest(\s|\\|$)/.test(nightly), 'nightly workflow must never mark release as latest')
})
