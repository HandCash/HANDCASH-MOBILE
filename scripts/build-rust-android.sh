#!/usr/bin/env bash
# Build pure-Rust HandCash mobile library (`handcash-mobile-app` -> `libhandcash_mobile_app.so`,
# or `handcash-mobile-ffi` -> `libhandcash_mobile.so`) for Android with [profile.mobile-release]
# and 16 KB ELF page alignment (Android 15+).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DESKTOP_DIR="${HANDCASH_DESKTOP_DIR:-$ROOT/../HANDCASH-DESKTOP}"
NATIVE_DIR="$DESKTOP_DIR/native-desktop"
MANIFEST="$NATIVE_DIR/Cargo.toml"
RUST_PKG="${RUST_MOBILE_PACKAGE:-handcash-mobile-app}"
case "$RUST_PKG" in
  handcash-mobile-app) LIB_FILE="libhandcash_mobile_app.so" ;;
  handcash-mobile-ffi) LIB_FILE="libhandcash_mobile.so" ;;
  *)
    echo "ERROR: Unsupported RUST_MOBILE_PACKAGE: $RUST_PKG (expected handcash-mobile-app or handcash-mobile-ffi)" >&2
    exit 1
    ;;
esac
PKG_MANIFEST="$NATIVE_DIR/crates/$RUST_PKG/Cargo.toml"
OUT_DIR="${HANDCASH_ANDROID_JNILIBS:-$ROOT/android/app/src/main/jniLibs}"
ABIS="${HANDCASH_ANDROID_ABIS:-arm64-v8a}"
MIN_SDK="${HANDCASH_ANDROID_MIN_SDK:-29}"
NDK_VERSION="${HANDCASH_ANDROID_NDK_VERSION:-27.2.12479018}"

if [[ -d "$HOME/.cargo/bin" && ":$PATH:" != *":$HOME/.cargo/bin:"* ]]; then
  export PATH="$HOME/.cargo/bin:$PATH"
fi

if [[ ! -f "$MANIFEST" ]]; then
  echo "ERROR: Missing $MANIFEST (set HANDCASH_DESKTOP_DIR)" >&2
  exit 1
fi

if [[ ! -f "$PKG_MANIFEST" ]]; then
  echo "ERROR: Missing $PKG_MANIFEST — Desktop checkout at $DESKTOP_DIR does not include $RUST_PKG." >&2
  exit 1
fi

if ! command -v cargo >/dev/null 2>&1 || ! command -v rustup >/dev/null 2>&1; then
  echo "ERROR: Rust toolchain (cargo + rustup) is required to build $LIB_FILE" >&2
  exit 1
fi

if ! command -v cargo-ndk >/dev/null 2>&1; then
  echo "ERROR: cargo-ndk is required (install with: cargo install cargo-ndk --locked)" >&2
  exit 1
fi

ndk_major() {
  awk -F= '/^Pkg\.Revision/{gsub(/ /,"",$2); split($2,a,"."); print a[1]}' "$1/source.properties" 2>/dev/null || echo 0
}

# Resolve Android NDK (prefers explicit override, pinned r27+, or newest r27+ in SDK).
resolve_ndk() {
  local sdk_root="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/.local/android-sdk}}"
  local candidate
  for candidate in "${ANDROID_NDK_HOME:-}" "${ANDROID_NDK_ROOT:-}"; do
    if [[ -n "$candidate" && -d "$candidate/toolchains/llvm/prebuilt" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  for candidate in "$sdk_root/ndk/$NDK_VERSION" "${ANDROID_NDK_LATEST_HOME:-}"; do
    if [[ -n "$candidate" && -d "$candidate/toolchains/llvm/prebuilt" ]] && (( $(ndk_major "$candidate") >= 27 )); then
      echo "$candidate"
      return 0
    fi
  done
  if [[ -d "$sdk_root/ndk" ]]; then
    local latest
    latest="$(ls -1d "$sdk_root"/ndk/* 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "$latest" && -d "$latest/toolchains/llvm/prebuilt" ]] && (( $(ndk_major "$latest") >= 27 )); then
      echo "$latest"
      return 0
    fi
  fi
  return 1
}

ANDROID_NDK_HOME="$(resolve_ndk || true)"
if [[ -z "$ANDROID_NDK_HOME" ]]; then
  echo "ERROR: Android NDK >= r27 not found. Install with sdkmanager \"ndk;${NDK_VERSION}\" or set ANDROID_NDK_HOME." >&2
  exit 1
fi
export ANDROID_NDK_HOME
echo "[build-rust-android] using ANDROID_NDK_HOME=$ANDROID_NDK_HOME"

host_os="$(uname -s)"
host_arch="$(uname -m)"
if [[ "$host_os" == "Linux" && ("$host_arch" == "aarch64" || "$host_arch" == "arm64") ]]; then
  clang_bin=""
  for prebuilt_dir in linux-aarch64 linux-arm64 linux-x86_64; do
    if [[ -x "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/$prebuilt_dir/bin/clang" ]]; then
      clang_bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/$prebuilt_dir/bin/clang"
      break
    fi
  done
  if [[ -z "$clang_bin" ]]; then
    clang_bin="$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -maxdepth 3 -name clang \( -type f -o -type l \) 2>/dev/null | head -n 1 || true)"
  fi
  if [[ -z "$clang_bin" ]] || ! "$clang_bin" --version >/dev/null 2>&1; then
    echo "ERROR: Android NDK at $ANDROID_NDK_HOME cannot execute on Linux $host_arch (Google NDK is x86_64-only)." >&2
    echo "Build the pure-Rust APK on x86_64 Linux (GitHub Actions release-apk.yml) or macOS, or set ANDROID_NDK_HOME to a Linux aarch64 NDK." >&2
    exit 1
  fi
fi

abi_to_rust_target() {
  case "$1" in
    arm64-v8a) echo "aarch64-linux-android" ;;
    armeabi-v7a) echo "armv7-linux-androideabi" ;;
    x86_64) echo "x86_64-linux-android" ;;
    x86) echo "i686-linux-android" ;;
    *)
      echo "ERROR: Unsupported Android ABI: $1" >&2
      return 1
      ;;
  esac
}

installed_targets="$(cd "$NATIVE_DIR" && rustup target list --installed)"
ABI_ARGS=()
for abi in $ABIS; do
  target="$(abi_to_rust_target "$abi")"
  if ! grep -qx "$target" <<< "$installed_targets"; then
    echo "[build-rust-android] installing Rust target $target…"
    (cd "$NATIVE_DIR" && rustup target add "$target")
    installed_targets="$(cd "$NATIVE_DIR" && rustup target list --installed)"
  fi
  ABI_ARGS+=("-t" "$abi")
  rm -f "$OUT_DIR/$abi/$LIB_FILE"
done

mkdir -p "$OUT_DIR"

# Enforce 16 KB ELF segment alignment required by Android 15+ devices.
export RUSTFLAGS="${RUSTFLAGS:-} -C link-arg=-Wl,-z,max-page-size=16384"

(cd "$NATIVE_DIR" && cargo ndk \
  --platform "$MIN_SDK" \
  "${ABI_ARGS[@]}" \
  -o "$OUT_DIR" \
  build \
  -p "$RUST_PKG" \
  --profile mobile-release)

for abi in $ABIS; do
  so_path="$OUT_DIR/$abi/$LIB_FILE"
  if [[ ! -s "$so_path" ]]; then
    echo "ERROR: Expected non-empty $so_path after cargo-ndk build" >&2
    exit 1
  fi
done

echo "[build-rust-android] built $LIB_FILE for ($ABIS) -> $OUT_DIR"
ls -lh "$OUT_DIR"/*/$LIB_FILE
