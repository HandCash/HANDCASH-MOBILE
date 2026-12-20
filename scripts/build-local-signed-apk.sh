#!/usr/bin/env bash
set -euo pipefail

# Local helper to build and dual-sign a production-lineage APK on Linux (including aarch64)
# using keystores in ~/.handcash/android-signing/ and native-android/signing-lineage.bin.
#
# Usage:
#   bash scripts/build-local-signed-apk.sh [path/to/signing.env]

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# 1. Auto-source local signing env file (custom arg, or ~/.handcash/android-signing/.env, or ~/.handcash/.env)
ENV_FILE="${1:-}"
if [[ -n "$ENV_FILE" ]]; then
  [[ -f "$ENV_FILE" ]] || { echo "Env file not found: $ENV_FILE" >&2; exit 1; }
elif [[ -f "$HOME/.handcash/android-signing/.env" ]]; then
  ENV_FILE="$HOME/.handcash/android-signing/.env"
elif [[ -f "$HOME/.handcash/.env" ]]; then
  ENV_FILE="$HOME/.handcash/.env"
fi

if [[ -n "$ENV_FILE" ]]; then
  echo "Loading signing env from $ENV_FILE"
  set -a
  source "$ENV_FILE"
  set +a
fi

# 2. Wire up local keystores and production v3 signing lineage defaults
export HANDCASH_BUILD_TYPE="${HANDCASH_BUILD_TYPE:-release}"
export HANDCASH_ANDROID_KEYSTORE="${HANDCASH_ANDROID_KEYSTORE:-$HOME/.handcash/android-signing/handcash-lab-old.keystore}"
export HANDCASH_ANDROID_KEY_ALIAS="${HANDCASH_ANDROID_KEY_ALIAS:-androiddebugkey}"
export HANDCASH_ANDROID_STORE_PASSWORD="${HANDCASH_ANDROID_STORE_PASSWORD:-android}"
export HANDCASH_ANDROID_KEY_PASSWORD="${HANDCASH_ANDROID_KEY_PASSWORD:-$HANDCASH_ANDROID_STORE_PASSWORD}"
export HANDCASH_ANDROID_CERT_SHA256="${HANDCASH_ANDROID_CERT_SHA256:-b6de8e22d0cf9bf4a01c0f60e004a98de8d1e9a1f611adaf9945b38498f64ec4}"

export HANDCASH_ANDROID_NEXT_KEYSTORE="${HANDCASH_ANDROID_NEXT_KEYSTORE:-$HOME/.handcash/android-signing/handcash-release.p12}"
export HANDCASH_ANDROID_NEXT_KEY_ALIAS="${HANDCASH_ANDROID_NEXT_KEY_ALIAS:-handcash-release}"
export HANDCASH_ANDROID_NEXT_CERT_SHA256="${HANDCASH_ANDROID_NEXT_CERT_SHA256:-4a0dae371b99461cc6db57c63d7105cb9ffde34d3bb6b3f4dbfaa148442d8c4e}"

if [[ -z "${HANDCASH_ANDROID_NEXT_STORE_PASSWORD:-}" ]] && command -v secret-tool >/dev/null 2>&1; then
  HANDCASH_ANDROID_NEXT_STORE_PASSWORD="$(secret-tool lookup service handcash-android-release account "$HANDCASH_ANDROID_NEXT_KEY_ALIAS" 2>/dev/null || true)"
  export HANDCASH_ANDROID_NEXT_STORE_PASSWORD
fi

[[ -f "$ROOT/native-android/signing-lineage.bin" ]] || { echo "Missing $ROOT/native-android/signing-lineage.bin" >&2; exit 1; }
[[ -f "$HANDCASH_ANDROID_KEYSTORE" ]] || { echo "Missing parent keystore: $HANDCASH_ANDROID_KEYSTORE" >&2; exit 1; }
[[ -f "$HANDCASH_ANDROID_NEXT_KEYSTORE" ]] || { echo "Missing next keystore: $HANDCASH_ANDROID_NEXT_KEYSTORE" >&2; exit 1; }
if [[ -z "${HANDCASH_ANDROID_NEXT_STORE_PASSWORD:-}" ]]; then
  echo "Missing HANDCASH_ANDROID_NEXT_STORE_PASSWORD for $HANDCASH_ANDROID_NEXT_KEYSTORE." >&2
  echo 'Set it in ~/.handcash/.env, ~/.handcash/android-signing/.env, or pass a custom env file as $1.' >&2
  exit 1
fi

# 3. Clear any incompatible cached JDK (e.g. x86-64 on Linux aarch64) so build-apk.sh installs native ARM64 JDK 21
export JDK_ROOT="${JDK_ROOT:-$HOME/.local/jdk}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/.local/android-sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

if [[ -d "$JDK_ROOT" ]]; then
  shopt -s nullglob
  for jdk_dir in "$JDK_ROOT"/jdk-21*; do
    java_bin="$jdk_dir/bin/java"
    [[ -x "$jdk_dir/Contents/Home/bin/java" ]] && java_bin="$jdk_dir/Contents/Home/bin/java"
    if [[ ! -x "$java_bin" ]] || ! "$java_bin" -version >/dev/null 2>&1; then
      echo "Removing incompatible cached JDK: $jdk_dir"
      rm -rf "$jdk_dir"
    fi
  done
  shopt -u nullglob
fi
if [[ -n "${JAVA_HOME:-}" ]] && ! "${JAVA_HOME}/bin/java" -version >/dev/null 2>&1; then
  unset JAVA_HOME
fi

# 4. Default ALLOW_DIRTY_UI_CORE=1 and temporarily align ui-core-source.json to local ../HANDCASH-DESKTOP
export ALLOW_DIRTY_UI_CORE="${ALLOW_DIRTY_UI_CORE:-1}"

DESKTOP_ROOT="$(cd "$ROOT/../HANDCASH-DESKTOP" && pwd)"
DESKTOP_SHA="$(git -C "$DESKTOP_ROOT" rev-parse HEAD)"
DESKTOP_VER="$(node -p "require('$DESKTOP_ROOT/packages/wallet-ui/package.json').version")"

UI_PIN_FILE="$ROOT/ui-core-source.json"
UI_PIN_BACKUP=""
restore_ui_pin() {
  if [[ -n "$UI_PIN_BACKUP" && -f "$UI_PIN_BACKUP" ]]; then
    mv -f "$UI_PIN_BACKUP" "$UI_PIN_FILE"
  fi
}
trap restore_ui_pin EXIT

CURRENT_SHA="$(node -p "require('$UI_PIN_FILE').gitSha")"
CURRENT_VER="$(node -p "require('$UI_PIN_FILE').version")"
if [[ "$CURRENT_SHA" != "$DESKTOP_SHA" || "$CURRENT_VER" != "$DESKTOP_VER" ]]; then
  UI_PIN_BACKUP="$(mktemp)"
  cp "$UI_PIN_FILE" "$UI_PIN_BACKUP"
  cat > "$UI_PIN_FILE" <<EOF
{
  "gitSha": "${DESKTOP_SHA}",
  "version": "${DESKTOP_VER}"
}
EOF
  echo "Temporarily aligned ui-core-source.json to local Desktop ${DESKTOP_VER} (${DESKTOP_SHA:0:8}); will restore on exit."
fi

# 5. Build and dual-sign APK (build-apk.sh installs native JDK 21 + Android SDK cmdline-tools/platform-tools/build-tools if missing)
bash "$ROOT/scripts/build-apk.sh"

MOBILE_VERSION="$(node -p "require('./package.json').version")"
APK_OUT="$ROOT/artifacts/handcash-mobile-${MOBILE_VERSION}.apk"
if [[ -x "$ANDROID_HOME/platform-tools/adb" && -f "$APK_OUT" ]]; then
  echo "To install in place over USB: $ANDROID_HOME/platform-tools/adb install -r $APK_OUT"
fi
