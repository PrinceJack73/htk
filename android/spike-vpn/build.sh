#!/usr/bin/env bash
# S2 spike build: no Gradle, just aapt2 + javac + d8 + apksigner.
# Usage: ./build.sh [path-to-ca.pem]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BT="$SDK/build-tools/36.0.0"
PLATFORM="$SDK/platforms/android-36/android.jar"
CA="${1:-${TMPDIR:-/tmp}/htk-android/ca/ca.pem}"

command -v javac >/dev/null || { echo "javac not found"; exit 1; }
[ -f "$PLATFORM" ] || { echo "missing $PLATFORM"; exit 1; }

echo "==> resources"
rm -rf "$HERE/build"
mkdir -p "$HERE/build/classes" "$HERE/build/dex" "$HERE/res/raw"
cp "$CA" "$HERE/res/raw/htk_ca.pem"
"$BT/aapt2" compile --dir "$HERE/res" -o "$HERE/build/res.zip"
"$BT/aapt2" link -o "$HERE/build/base.apk" \
  -I "$PLATFORM" \
  --manifest "$HERE/AndroidManifest.xml" \
  --min-sdk-version 29 --target-sdk-version 36 \
  "$HERE/build/res.zip"

echo "==> javac"
find "$HERE/src" -name '*.java' -print0 | xargs -0 javac --release 17 \
  -classpath "$PLATFORM" \
  -d "$HERE/build/classes"

echo "==> d8"
find "$HERE/build/classes" -name '*.class' -print0 | xargs -0 "$BT/d8" --lib "$PLATFORM" --min-api 29 --output "$HERE/build/dex"

echo "==> package"
cp "$HERE/build/base.apk" "$HERE/build/app-unsigned.apk"
(cd "$HERE/build/dex" && zip -q -j "$HERE/build/app-unsigned.apk" classes.dex)

KS="${HOME}/.android/debug.keystore"
if [ ! -f "$KS" ]; then
  keytool -genkeypair -keystore "$KS" -storepass android -keypass android \
    -alias androiddebugkey -dname "CN=Android Debug,O=Android,C=US" \
    -keyalg RSA -keysize 2048 -validity 10000 >/dev/null
fi

"$BT/zipalign" -f 4 "$HERE/build/app-unsigned.apk" "$HERE/build/app-aligned.apk"
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android \
  --ks-key-alias androiddebugkey \
  --out "$HERE/build/htk-spike.apk" "$HERE/build/app-aligned.apk"

echo "built: $HERE/build/htk-spike.apk"
