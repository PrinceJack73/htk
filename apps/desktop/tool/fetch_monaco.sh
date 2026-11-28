#!/usr/bin/env bash
# Re-vendor the Monaco editor into assets/monaco/ (offline copy).
#
# Usage: tool/fetch_monaco.sh [version]     (default: 0.52.2)
#
# Downloads the npm tarball, copies `min/vs` (the AMD/minified build used by
# assets/monaco/index.html) plus the license files. The hand-written
# index.html is left untouched. Afterwards, refresh the `assets:` list in
# pubspec.yaml if the printed directory list changed.
set -euo pipefail

VERSION="${1:-0.52.2}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/assets/monaco"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Fetching monaco-editor@$VERSION…"
(cd "$TMP" && npm pack "monaco-editor@$VERSION" --silent >/dev/null)
tar -xzf "$TMP"/monaco-editor-*.tgz -C "$TMP"

mkdir -p "$DEST"
rm -rf "$DEST/vs"
cp -R "$TMP/package/min/vs" "$DEST/vs"
cp "$TMP/package/LICENSE" "$DEST/LICENSE"
cp "$TMP/package/ThirdPartyNotices.txt" "$DEST/ThirdPartyNotices.txt"

echo "Monaco $VERSION vendored into $DEST/vs"
du -sh "$DEST/vs"
echo
echo "Asset directories for pubspec.yaml (Flutter asset dirs are not recursive):"
echo "    - assets/monaco/index.html"
echo "    - assets/monaco/LICENSE"
echo "    - assets/monaco/ThirdPartyNotices.txt"
echo "    - assets/monaco/vs/"
find "$DEST/vs" -mindepth 1 -type d | sed "s|^$ROOT/|    - |; s|$|/|" | LC_ALL=C sort
