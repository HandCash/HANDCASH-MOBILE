#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Reject an unpinned or dirty pure-Rust Desktop base before downloading tools.
node "$ROOT/scripts/assert-ui-core.mjs"

# Refuse an unsigned release before downloading tools or modifying android/.
if [[ "${HANDCASH_BUILD_TYPE:-release}" != "debug" ]]; then
  : "${HANDCASH_ANDROID_KEYSTORE:?Release requires the stable private signing keystore}"
  : "${HANDCASH_ANDROID_STORE_PASSWORD:?Release requires store password}"
  : "${HANDCASH_ANDROID_KEY_ALIAS:?Release requires key alias}"
  : "${HANDCASH_ANDROID_KEY_PASSWORD:?Release requires key password}"
  : "${HANDCASH_ANDROID_CERT_SHA256:?Release requires the expected signer certificate fingerprint}"
fi

DESKTOP_DIR="${HANDCASH_DESKTOP_DIR:-$ROOT/../HANDCASH-DESKTOP}"
RUST_PKG="${RUST_MOBILE_PACKAGE:-handcash-mobile-app}"
case "$RUST_PKG" in
  handcash-mobile-app) LIB_FILE="libhandcash_mobile_app.so" ;;
  handcash-mobile-ffi) LIB_FILE="libhandcash_mobile.so" ;;
  *)
    echo "ERROR: Unsupported RUST_MOBILE_PACKAGE: $RUST_PKG" >&2
    exit 1
    ;;
esac

JDK_ROOT="${JDK_ROOT:-$HOME/.local/jdk}"
ANDROID_HOME="${ANDROID_HOME:-$HOME/.local/android-sdk}"
export ANDROID_HOME
export ANDROID_SDK_ROOT="$ANDROID_HOME"

os="$(uname -s)"
arch="$(uname -m)"
case "$os" in
  Darwin)
    sdk_zip="commandlinetools-mac-11076708_latest.zip"
    [[ "$arch" == "arm64" ]] && jdk_arch="aarch64" || jdk_arch="x64"
    adoptium_os="mac"
  ;;
  Linux)
    sdk_zip="commandlinetools-linux-11076708_latest.zip"
    [[ "$arch" == "aarch64" || "$arch" == "arm64" ]] && jdk_arch="aarch64" || jdk_arch="x64"
    adoptium_os="linux"
  ;;
  *) echo "Unsupported OS: $os" >&2; exit 1 ;;
esac

if [[ -z "${JAVA_HOME:-}" || ! -x "${JAVA_HOME}/bin/java" ]]; then
  if [[ "$os" == "Darwin" ]] && compgen -G "$JDK_ROOT/jdk-21*/Contents/Home/bin/java" > /dev/null; then
    JAVA_HOME="$(echo "$JDK_ROOT"/jdk-21*/Contents/Home)"
  elif compgen -G "$JDK_ROOT/jdk-21*/bin/java" > /dev/null; then
    JAVA_HOME="$(echo "$JDK_ROOT"/jdk-21*)"
  else
    echo "Downloading portable Temurin JDK 21…"
    mkdir -p "$JDK_ROOT"
    curl -fsSL "https://api.adoptium.net/v3/binary/latest/21/ga/${adoptium_os}/${jdk_arch}/jdk/hotspot/normal/eclipse?project=jdk" \
      -o /tmp/handcash-jdk21.tar.gz
    tar -xzf /tmp/handcash-jdk21.tar.gz -C "$JDK_ROOT"
    if [[ "$os" == "Darwin" ]] && compgen -G "$JDK_ROOT/jdk-21*/Contents/Home/bin/java" > /dev/null; then
      JAVA_HOME="$(echo "$JDK_ROOT"/jdk-21*/Contents/Home)"
    else
      JAVA_HOME="$(echo "$JDK_ROOT"/jdk-21*)"
    fi
  fi
fi
export JAVA_HOME
export PATH="$JAVA_HOME/bin:$PATH"

if [[ ! -x "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" ]]; then
  echo "Downloading Android cmdline-tools ($os)…"
  mkdir -p "$ANDROID_HOME/cmdline-tools"
  curl -fsSL "https://dl.google.com/android/repository/${sdk_zip}" \
    -o /tmp/android-cmdline-tools.zip
  rm -rf /tmp/android-cmdline-tools
  unzip -q /tmp/android-cmdline-tools.zip -d /tmp/android-cmdline-tools
  rm -rf "$ANDROID_HOME/cmdline-tools/latest"
  mkdir -p "$ANDROID_HOME/cmdline-tools/latest"
  mv /tmp/android-cmdline-tools/cmdline-tools/* "$ANDROID_HOME/cmdline-tools/latest/"
fi

HANDCASH_ANDROID_ABIS="${HANDCASH_ANDROID_ABIS:-arm64-v8a}"
HANDCASH_ANDROID_NDK_VERSION="${HANDCASH_ANDROID_NDK_VERSION:-27.2.12479018}"
export HANDCASH_ANDROID_ABIS HANDCASH_ANDROID_NDK_VERSION

ndkMajor() {
  awk -F= '/^Pkg\.Revision/{gsub(/ /,"",$2); split($2,a,"."); print a[1]}' "$1/source.properties" 2>/dev/null || echo 0
}

SDK_PACKAGES=("platform-tools" "platforms;android-35" "build-tools;35.0.0")
if [[ -z "${ANDROID_NDK_HOME:-}" || ! -d "${ANDROID_NDK_HOME}/toolchains/llvm/prebuilt" ]]; then
  if [[ -d "$ANDROID_HOME/ndk/$HANDCASH_ANDROID_NDK_VERSION/toolchains/llvm/prebuilt" ]]; then
    export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/$HANDCASH_ANDROID_NDK_VERSION"
  elif [[ -n "${ANDROID_NDK_LATEST_HOME:-}" && -d "${ANDROID_NDK_LATEST_HOME}/toolchains/llvm/prebuilt" ]] && (( $(ndkMajor "$ANDROID_NDK_LATEST_HOME") >= 27 )); then
    export ANDROID_NDK_HOME="$ANDROID_NDK_LATEST_HOME"
  elif [[ "$os" != "Linux" || ("$arch" != "aarch64" && "$arch" != "arm64") ]]; then
    SDK_PACKAGES+=("ndk;${HANDCASH_ANDROID_NDK_VERSION}")
  fi
fi

"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$ANDROID_HOME" \
  "${SDK_PACKAGES[@]}" >/tmp/sdkmanager.log < <(yes)

if [[ -z "${ANDROID_NDK_HOME:-}" && -d "$ANDROID_HOME/ndk/$HANDCASH_ANDROID_NDK_VERSION/toolchains/llvm/prebuilt" ]]; then
  export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/$HANDCASH_ANDROID_NDK_VERSION"
fi

GRADLE_ARGS=()
if [[ "$os" == "Linux" && ("$arch" == "aarch64" || "$arch" == "arm64") ]]; then
  AAPT2_OVERRIDE="${ANDROID_AAPT2_OVERRIDE:-$ANDROID_HOME/build-tools/35.0.0/aapt2}"
  if [[ ! -x "$AAPT2_OVERRIDE" ]]; then
    AAPT2_OVERRIDE="$(command -v aapt2 || true)"
  fi
  if [[ -n "$AAPT2_OVERRIDE" ]]; then
    GRADLE_ARGS+=("-Pandroid.aapt2FromMavenOverride=$AAPT2_OVERRIDE")
  fi
fi

# Seed pure-Rust Gradle host from HANDCASH-DESKTOP/mobile-android when android/ is absent.
if [[ ! -d android ]]; then
  TEMPLATE="$DESKTOP_DIR/mobile-android"
  [[ -d "$TEMPLATE" ]] || { echo "ERROR: Missing Gradle host template at $TEMPLATE" >&2; exit 1; }
  mkdir -p android
  cp -r "$TEMPLATE/build.gradle" "$TEMPLATE/settings.gradle" "$TEMPLATE/gradle.properties" "$TEMPLATE/gradlew" "$TEMPLATE/gradle" android/
  mkdir -p android/app
  cp -r "$TEMPLATE/app/build.gradle" "$TEMPLATE/app/src" android/app/
  rm -rf android/app/src/main/jniLibs
fi

node "$ROOT/scripts/patch-android.mjs"

# Build pure-Rust library into android/app/src/main/jniLibs (16 KB ELF page-aligned).
bash "$ROOT/scripts/build-rust-android.sh"

(
  cd android
  if [[ "${HANDCASH_BUILD_TYPE:-release}" == "debug" ]]; then
    GRADLE_TASK=assembleDebug
  else
    GRADLE_TASK=assembleRelease
  fi
  GRADLE_LOG="$(mktemp)"
  trap 'rm -f "$GRADLE_LOG"' EXIT
  attempt=1
  max_attempts=3
  while true; do
    set +e
    ./gradlew ${GRADLE_ARGS[@]+"${GRADLE_ARGS[@]}"} "$GRADLE_TASK" 2>&1 | tee "$GRADLE_LOG"
    status="${PIPESTATUS[0]}"
    set -e
    if [[ "$status" -eq 0 ]]; then
      break
    fi
    if (( attempt < max_attempts )) && grep -Eqi 'status code 429|Too Many Requests|Could not GET|Could not HEAD' "$GRADLE_LOG"; then
      backoff=$((attempt * 15))
      echo "[build-apk] Gradle hit transient Maven/network error (attempt ${attempt}/${max_attempts}); retrying in ${backoff}s…" >&2
      sleep "$backoff"
      attempt=$((attempt + 1))
      continue
    fi
    exit "$status"
  done
)

MOBILE_VERSION="$(node -p "require('./package.json').version")"
APKSIGNER="$ANDROID_HOME/build-tools/35.0.0/apksigner"

if [[ "${HANDCASH_BUILD_TYPE:-release}" == "debug" ]]; then
  APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
else
  APK="$ROOT/android/app/build/outputs/apk/release/app-release.apk"
fi

# Fail closed if the expected Rust native library is missing from the built APK.
# Capture entries first so grep -q cannot trigger SIGPIPE on unzip under pipefail.
apk_entries="$(unzip -Z1 "$APK")"
for abi in $HANDCASH_ANDROID_ABIS; do
  if ! grep -Fxq "lib/${abi}/${LIB_FILE}" <<< "$apk_entries"; then
    echo "ERROR: APK missing lib/${abi}/${LIB_FILE} — refusing unbundled build." >&2
    exit 1
  fi
done

signerFor() {
  "$APKSIGNER" verify --print-certs --min-sdk-version "$1" --max-sdk-version "$2" "$3" 2>/dev/null \
    | awk '/Signer #1 certificate SHA-256 digest:/ {print $NF}'
}
rotateApk() {
  local apk="$1" lineage="$2"
  local old_ks="$3" old_alias="$4" old_store_env="$5" old_key_env="$6"
  local next_ks="$7" next_alias="$8" next_pass_env="$9" old_sha="${10}" next_sha="${11}"
  local rotated="${apk}.rotated"
  [[ -f "$lineage" ]] || { echo "Missing signing lineage $lineage" >&2; exit 1; }
  [[ -f "$old_ks" ]] || { echo "Previous keystore $old_ks not found — rotation needs the key phones already trust" >&2; exit 1; }
  [[ -f "$next_ks" ]] || { echo "Next keystore $next_ks not found" >&2; exit 1; }
  "$APKSIGNER" sign \
    --ks "$old_ks" --ks-key-alias "$old_alias" \
    --ks-pass "env:${old_store_env}" --key-pass "env:${old_key_env}" \
    --next-signer --ks "$next_ks" --ks-key-alias "$next_alias" --ks-pass "env:${next_pass_env}" \
    --lineage "$lineage" --rotation-min-sdk-version 28 \
    --out "$rotated" "$apk"
  mv -f "$rotated" "$apk"
  rm -f "${rotated}.idsig" "${apk}.idsig"
  local got_old got_next
  got_old="$(signerFor 23 27 "$apk")"
  got_next="$(signerFor 28 35 "$apk")"
  [[ "$got_old" == "$old_sha" ]] || { echo "Android 6-8 signer is ${got_old:-missing}, expected $old_sha" >&2; exit 1; }
  [[ "$got_next" == "$next_sha" ]] || { echo "Android 9+ signer is ${got_next:-missing}, expected $next_sha" >&2; exit 1; }
  echo "Rotated APK in place (lineage): Android 6-8=$got_old  Android 9+=$got_next"
}

if [[ "${HANDCASH_BUILD_TYPE:-release}" != "debug" ]]; then
  LINEAGE="$ROOT/native-android/signing-lineage.bin"
  NEXT_KS="${HANDCASH_ANDROID_NEXT_KEYSTORE:-$HOME/.handcash/android-signing/handcash-release.p12}"
  NEXT_ALIAS="${HANDCASH_ANDROID_NEXT_KEY_ALIAS:-handcash-release}"
  NEXT_SHA="${HANDCASH_ANDROID_NEXT_CERT_SHA256:-4a0dae371b99461cc6db57c63d7105cb9ffde34d3bb6b3f4dbfaa148442d8c4e}"
  NEXT_PASS="${HANDCASH_ANDROID_NEXT_STORE_PASSWORD:-}"
  if [[ -f "$LINEAGE" && -f "$NEXT_KS" && -n "$NEXT_PASS" ]]; then
    export HANDCASH_ANDROID_NEXT_STORE_PASSWORD="$NEXT_PASS"
    rotateApk "$APK" "$LINEAGE" \
      "$HANDCASH_ANDROID_KEYSTORE" "$HANDCASH_ANDROID_KEY_ALIAS" HANDCASH_ANDROID_STORE_PASSWORD HANDCASH_ANDROID_KEY_PASSWORD \
      "$NEXT_KS" "$NEXT_ALIAS" HANDCASH_ANDROID_NEXT_STORE_PASSWORD \
      "$HANDCASH_ANDROID_CERT_SHA256" "$NEXT_SHA"
  else
    echo "ERROR: Production release requires signing-lineage.bin, next keystore, and HANDCASH_ANDROID_NEXT_STORE_PASSWORD." >&2
    exit 1
  fi
fi

mkdir -p "$ROOT/artifacts"
OUT="$ROOT/artifacts/handcash-mobile-${MOBILE_VERSION}.apk"
cp -f "$APK" "$OUT"
sha256sum "$OUT" | tee "$OUT.sha256"
if [[ -f "$ROOT/artifacts/ui-core-pin.json" ]]; then
  cp -f "$ROOT/artifacts/ui-core-pin.json" "$ROOT/artifacts/handcash-mobile-${MOBILE_VERSION}.ui-core-pin.json"
fi
echo "[build-apk] ok $OUT ($RUST_PKG -> $LIB_FILE)"
