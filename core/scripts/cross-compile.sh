#!/usr/bin/env bash
# ADR-0005 proof: the core must build for Android and iOS without OpenSSL.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-$HOME/Library/Android/sdk/ndk/28.2.13676358}}"
if [ ! -d "$NDK" ]; then
  echo "Android NDK not found. Set ANDROID_NDK_HOME." >&2
  exit 1
fi

HOST_TAG="$(ls "$NDK/toolchains/llvm/prebuilt" | head -1)"
TOOL="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin"

export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$TOOL/aarch64-linux-android24-clang"
export CC_aarch64_linux_android="$TOOL/aarch64-linux-android24-clang"
export AR_aarch64_linux_android="$TOOL/llvm-ar"

echo "==> aarch64-linux-android"
cargo build -p htk-core --release --target aarch64-linux-android

echo "==> aarch64-apple-ios"
cargo build -p htk-core --release --target aarch64-apple-ios

echo
echo "artifacts:"
ls -lh \
  target/aarch64-linux-android/release/libhtk_core.so \
  target/aarch64-apple-ios/release/libhtk_core.a
