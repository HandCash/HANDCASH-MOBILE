#!/usr/bin/env bash
# Build pure-Rust mobile static library (`handcash-mobile-app` or `handcash-mobile-ffi`)
# as `HandCashMobile.xcframework` for iOS (aarch64-apple-ios + aarch64-apple-ios-sim)
# using [profile.mobile-release].
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DESKTOP_DIR="${HANDCASH_DESKTOP_DIR:-$ROOT/../HANDCASH-DESKTOP}"
MANIFEST="$DESKTOP_DIR/native-desktop/Cargo.toml"
RUST_PKG="${RUST_MOBILE_PACKAGE:-handcash-mobile-app}"
case "$RUST_PKG" in
  handcash-mobile-app) LIB_NAME="libhandcash_mobile_app.a" ;;
  handcash-mobile-ffi) LIB_NAME="libhandcash_mobile.a" ;;
  *)
    echo "ERROR: Unsupported RUST_MOBILE_PACKAGE: $RUST_PKG" >&2
    exit 1
    ;;
esac
HEADER_DIR="$DESKTOP_DIR/native-desktop/crates/handcash-mobile-ffi/include"
TARGET_DIR="$DESKTOP_DIR/native-desktop/target"
OUT_XCFRAMEWORK="${HANDCASH_IOS_XCFRAMEWORK:-$ROOT/ios/Frameworks/HandCashMobile.xcframework}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: iOS XCFramework builds require macOS with Xcode installed" >&2
  exit 1
fi

if [[ ! -f "$MANIFEST" ]]; then
  echo "ERROR: Missing $MANIFEST (set HANDCASH_DESKTOP_DIR)" >&2
  exit 1
fi

rustup target add aarch64-apple-ios aarch64-apple-ios-sim >/dev/null

cargo build --manifest-path "$MANIFEST" -p "$RUST_PKG" \
  --profile mobile-release --target aarch64-apple-ios
cargo build --manifest-path "$MANIFEST" -p "$RUST_PKG" \
  --profile mobile-release --target aarch64-apple-ios-sim

STAGE_HEADERS="$(mktemp -d)"
trap 'rm -rf "$STAGE_HEADERS"' EXIT
if [[ "$RUST_PKG" == "handcash-mobile-ffi" && -f "$HEADER_DIR/handcash_mobile_ffi.h" ]]; then
  cp "$HEADER_DIR/handcash_mobile_ffi.h" "$STAGE_HEADERS/"
  cat > "$STAGE_HEADERS/module.modulemap" <<'EOF'
module HandCashMobileFFI {
    header "handcash_mobile_ffi.h"
    export *
}
EOF
fi

rm -rf "$OUT_XCFRAMEWORK"
mkdir -p "$(dirname "$OUT_XCFRAMEWORK")"

HeaderArgs=()
if [[ -f "$STAGE_HEADERS/module.modulemap" ]]; then
  HeaderArgs=(-headers "$STAGE_HEADERS")
fi

xcodebuild -create-xcframework \
  -library "$TARGET_DIR/aarch64-apple-ios/mobile-release/$LIB_NAME" \
  "${HeaderArgs[@]}" \
  -library "$TARGET_DIR/aarch64-apple-ios-sim/mobile-release/$LIB_NAME" \
  "${HeaderArgs[@]}" \
  -output "$OUT_XCFRAMEWORK"

echo "[build-rust-ios] built $OUT_XCFRAMEWORK ($RUST_PKG)"
