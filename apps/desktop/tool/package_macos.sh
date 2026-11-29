#!/usr/bin/env bash
#
# Build a self-contained macOS app bundle and DMG for the HTK desktop client.
#
#   ./apps/desktop/tool/package_macos.sh
#
# The daemon (core/crates/htk-cli, binary `htk`) is built for the host arch and
# copied into the app at Contents/Resources/bin/htk. The app bundle is signed
# ad-hoc by default, which is enough to run locally but does not satisfy
# Gatekeeper on other machines. Set CODESIGN_IDENTITY (and notarization
# variables) for a Developer ID build — see docs/packaging.md.
#
# Environment:
#   SKIP_BUILD=1          Reuse build/macos/Build/Products/Release/*.app and
#                         an existing core/target/release/htk.
#   SKIP_DMG=1            Stop after signing; do not create a DMG.
#   KEEP_SYMBOLS=1        Do not strip the bundled daemon.
#   CODESIGN_IDENTITY=…   Signing identity, e.g.
#                         "Developer ID Application: Name (TEAMID)".
#                         Default: "-" (ad-hoc).
#   APPLE_ID=…            Apple ID for notarization.
#   TEAM_ID=…             Developer Team ID for notarization.
#   NOTARY_PASSWORD=…     App-specific password for notarization.
#   NOTARY_PROFILE=…      notarytool keychain profile (preferred over
#                         APPLE_ID/TEAM_ID/NOTARY_PASSWORD).
#   BUILD_NAME=…          Override the marketing version (default: pubspec.yaml).
#   BUILD_NUMBER=…        Override the build number (default: pubspec.yaml).
#   DIST_DIR=…            Output directory (default: <repo>/dist).
#   CARGO_TARGET_DIR=…    Honoured by cargo; the release binary is read from it.
#   VERIFY_DMG=0          Skip the mount check after creating the DMG.
#
# Artifacts (DIST_DIR):
#   htk-<version>-<build>-macos-<arch>.dmg
#   htk-<version>-<build>-macos-<arch>.dmg.sha256
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd "$APP_DIR/../.." && pwd -P)"
PUBSPEC="$APP_DIR/pubspec.yaml"
APP_INFO="$APP_DIR/macos/Runner/Configs/AppInfo.xcconfig"
ENTITLEMENTS="$APP_DIR/macos/Runner/Release.entitlements"
PRODUCTS_DIR="$APP_DIR/build/macos/Build/Products/Release"
DIST_DIR="${DIST_DIR:-$REPO_ROOT/dist}"

log() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

cleanup_paths=()
cleanup() {
	for path in "${cleanup_paths[@]:-}"; do
		[[ -n "$path" ]] && rm -rf "$path"
	done
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Host and tool checks
# ---------------------------------------------------------------------------
[[ "$(uname -s)" == "Darwin" ]] ||
	die "packaging the macOS app requires macOS (found $(uname -s)); use a macOS host or CI runner."

for tool in cargo flutter codesign hdiutil xcrun strip ditto shasum; do
	command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done
[[ -x /usr/libexec/PlistBuddy ]] || die "missing /usr/libexec/PlistBuddy (Xcode command line tools)"
[[ -f "$PUBSPEC" ]] || die "missing $PUBSPEC"
[[ -f "$APP_INFO" ]] || die "missing $APP_INFO"
[[ -f "$ENTITLEMENTS" ]] || die "missing $ENTITLEMENTS"

ARCH="$(uname -m)"

# ---------------------------------------------------------------------------
# Version metadata (pubspec.yaml: `version: <name>+<build>`)
# ---------------------------------------------------------------------------
PUBSPEC_VERSION="$(sed -nE 's/^version:[[:space:]]*([^[:space:]#]+).*/\1/p' "$PUBSPEC" | head -n 1)"
[[ -n "$PUBSPEC_VERSION" ]] || die "could not read a version from $PUBSPEC"

DEFAULT_BUILD_NAME="${PUBSPEC_VERSION%%+*}"
if [[ "$PUBSPEC_VERSION" == *+* ]]; then
	DEFAULT_BUILD_NUMBER="${PUBSPEC_VERSION#*+}"
else
	DEFAULT_BUILD_NUMBER="1"
fi

BUILD_NAME="${BUILD_NAME:-$DEFAULT_BUILD_NAME}"
BUILD_NUMBER="${BUILD_NUMBER:-$DEFAULT_BUILD_NUMBER}"

[[ "$BUILD_NAME" =~ ^[0-9]+(\.[0-9]+){1,3}([._-][0-9A-Za-z]+)*$ ]] ||
	die "invalid BUILD_NAME '$BUILD_NAME' (expected dotted version digits)"
[[ "$BUILD_NUMBER" =~ ^[0-9]+(\.[0-9]+)*$ ]] ||
	die "invalid BUILD_NUMBER '$BUILD_NUMBER' (expected digits)"
[[ "$BUILD_NUMBER" != *.* ]] ||
	warn "BUILD_NUMBER '$BUILD_NUMBER' contains dots; CFBundleVersion works best as a monotonic integer"

log "packaging HTK desktop $BUILD_NAME ($BUILD_NUMBER) for $ARCH"

# Keep the checked-in xcconfig in sync with pubspec so a plain Xcode build
# stamps the same version as this script.
set_xcconfig_value() {
	local key="$1" value="$2" file="$3"
	if grep -qE "^[[:space:]]*${key}[[:space:]]*=" "$file"; then
		/usr/bin/sed -i '' -E "s|^[[:space:]]*${key}[[:space:]]*=.*|${key} = ${value}|" "$file"
	else
		printf '%s = %s\n' "$key" "$value" >>"$file"
	fi
}
set_xcconfig_value FLUTTER_BUILD_NAME "$BUILD_NAME" "$APP_INFO"
set_xcconfig_value FLUTTER_BUILD_NUMBER "$BUILD_NUMBER" "$APP_INFO"

# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------
if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
	log "building htk-cli (release)"
	(
		cd "$REPO_ROOT/core"
		cargo build --release -p htk-cli
	)

	log "building Flutter macOS app (release)"
	(
		cd "$APP_DIR"
		flutter build macos --release \
			--build-name "$BUILD_NAME" \
			--build-number "$BUILD_NUMBER"
	)
else
	log "SKIP_BUILD=1: reusing existing build products"
fi

# Resolve the cargo output directory exactly as cargo would.
if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
	if [[ "$CARGO_TARGET_DIR" == /* ]]; then
		CARGO_TARGET="$CARGO_TARGET_DIR"
	else
		CARGO_TARGET="$REPO_ROOT/core/$CARGO_TARGET_DIR"
	fi
else
	CARGO_TARGET="$REPO_ROOT/core/target"
fi
DAEMON_SRC="$CARGO_TARGET/release/htk"
[[ -x "$DAEMON_SRC" ]] ||
	die "daemon binary not found at $DAEMON_SRC (build core/crates/htk-cli first, or unset SKIP_BUILD)"

# Prefer the product named in AppInfo.xcconfig, but accept any single .app —
# generated Flutter products have historically used both Runner.app and
# <product>.app.
APP=""
if [[ -d "$PRODUCTS_DIR/htk_desktop.app" ]]; then
	APP="$PRODUCTS_DIR/htk_desktop.app"
else
	while IFS= read -r candidate; do
		[[ -n "$APP" ]] && die "multiple .app bundles under $PRODUCTS_DIR; expected exactly one"
		APP="$candidate"
	done < <(find "$PRODUCTS_DIR" -maxdepth 1 -type d -name '*.app' 2>/dev/null)
fi
[[ -n "$APP" && -d "$APP" ]] ||
	die "no .app found under $PRODUCTS_DIR; run without SKIP_BUILD=1"

APP_NAME="$(basename "$APP")"
INFO_PLIST="$APP/Contents/Info.plist"
APP_EXE="$APP/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$INFO_PLIST")"
[[ -f "$INFO_PLIST" ]] || die "missing $INFO_PLIST"
[[ -x "$APP_EXE" ]] || die "missing app executable $APP_EXE"

# ---------------------------------------------------------------------------
# Bundle the daemon
# ---------------------------------------------------------------------------
log "bundling daemon into $APP_NAME/Contents/Resources/bin/htk"
BIN_DIR="$APP/Contents/Resources/bin"
BIN_DST="$BIN_DIR/htk"
mkdir -p "$BIN_DIR"
rm -f "$BIN_DST"
ditto "$DAEMON_SRC" "$BIN_DST"
chmod 755 "$BIN_DST"

if [[ "${KEEP_SYMBOLS:-0}" == "1" ]]; then
	log "KEEP_SYMBOLS=1: not stripping the daemon"
else
	strip -x "$BIN_DST" 2>/dev/null || warn "strip failed; bundling the daemon unstripped"
fi
chmod 755 "$BIN_DST"

# Stamp versions after the build (flutter build normally does this already;
# this also covers SKIP_BUILD=1 and keeps the app and pubspec in lockstep).
set_plist_value() {
	local key="$1" value="$2" plist="$3"
	if ! /usr/libexec/PlistBuddy -c "Set :$key $value" "$plist" >/dev/null 2>&1; then
		/usr/libexec/PlistBuddy -c "Add :$key string $value" "$plist" >/dev/null
	fi
}
set_plist_value CFBundleShortVersionString "$BUILD_NAME" "$INFO_PLIST"
set_plist_value CFBundleVersion "$BUILD_NUMBER" "$INFO_PLIST"
log "stamped CFBundleShortVersionString=$BUILD_NAME CFBundleVersion=$BUILD_NUMBER"

# ---------------------------------------------------------------------------
# Sign
# ---------------------------------------------------------------------------
IDENTITY="${CODESIGN_IDENTITY:--}"
[[ -n "$IDENTITY" ]] || IDENTITY="-"

# The hardened runtime enables library validation, which rejects the
# Flutter-built frameworks when the app itself is only ad-hoc signed (each
# ad-hoc binary has its own identity, so dyld fails with "different Team IDs").
# Ad-hoc therefore signs without the runtime; Developer ID keeps it.
if [[ "$IDENTITY" == "-" ]]; then
	SIGN_ARGS=(--force --sign -)
else
	SIGN_ARGS=(--force --options runtime --timestamp --sign "$IDENTITY")
fi

log "signing bundled daemon with identity '$IDENTITY'"
codesign "${SIGN_ARGS[@]}" "$BIN_DST"

log "signing $APP_NAME with identity '$IDENTITY'"
codesign "${SIGN_ARGS[@]}" --entitlements "$ENTITLEMENTS" "$APP"

log "verifying code signature"
codesign --verify --deep --strict --verbose=2 "$APP"

# ---------------------------------------------------------------------------
# DMG
# ---------------------------------------------------------------------------
notary_mode=""
if [[ -n "${NOTARY_PROFILE:-}" ]]; then
	notary_mode="profile"
elif [[ -n "${APPLE_ID:-}" || -n "${TEAM_ID:-}" || -n "${NOTARY_PASSWORD:-}" ]]; then
	if [[ -n "${APPLE_ID:-}" && -n "${TEAM_ID:-}" && -n "${NOTARY_PASSWORD:-}" ]]; then
		notary_mode="apple-id"
	else
		die "incomplete notarization credentials: set NOTARY_PROFILE, or all of APPLE_ID, TEAM_ID and NOTARY_PASSWORD"
	fi
fi

if [[ -n "$notary_mode" && "$IDENTITY" == "-" ]]; then
	die "notarization requires a Developer ID signature; set CODESIGN_IDENTITY"
fi

notarize_file() {
	local target="$1" kind="$2"
	local submit_args=(--wait)
	if [[ "$notary_mode" == "profile" ]]; then
		submit_args+=(--keychain-profile "$NOTARY_PROFILE")
	else
		submit_args+=(--apple-id "$APPLE_ID" --team-id "$TEAM_ID" --password "$NOTARY_PASSWORD")
	fi

	log "submitting $kind for notarization (this can take several minutes)"
	xcrun notarytool submit "$target" "${submit_args[@]}"
	log "stapling notarization ticket to $kind"
	xcrun stapler staple "$target"
	xcrun stapler validate "$target"
}

DMG=""
if [[ "${SKIP_DMG:-0}" == "1" ]]; then
	if [[ -n "$notary_mode" ]]; then
		# Notarize a zip of the app so SKIP_DMG builds can still ship a ticket.
		tmp_zip="$(mktemp -d "${TMPDIR:-/tmp}/htk-notary.XXXXXX")"
		cleanup_paths+=("$tmp_zip")
		ZIP="$tmp_zip/$BUILD_NAME.zip"
		ditto -c -k --keepParent "$APP" "$ZIP"
		notarize_file "$ZIP" "app archive"
		log "verifying app with Gatekeeper"
		spctl -a -vvv "$APP"
	fi
	log "SKIP_DMG=1: no disk image created"
else
	command -v hdiutil >/dev/null 2>&1 || die "missing hdiutil"

	mkdir -p "$DIST_DIR"
	DMG="$DIST_DIR/htk-${BUILD_NAME}-${BUILD_NUMBER}-macos-${ARCH}.dmg"
	CHECKSUM="$DMG.sha256"
	rm -f "$DMG" "$CHECKSUM"

	STAGE="$(mktemp -d "${TMPDIR:-/tmp}/htk-dmg.XXXXXX")"
	cleanup_paths+=("$STAGE")

	log "staging $APP_NAME and an /Applications symlink"
	ditto "$APP" "$STAGE/$APP_NAME"
	ln -s /Applications "$STAGE/Applications"

	log "creating compressed DMG"
	hdiutil create \
		-volname "HTK $BUILD_NAME" \
		-srcfolder "$STAGE" \
		-fs HFS+ \
		-format UDZO \
		-ov \
		-quiet \
		"$DMG" >/dev/null
	hdiutil verify "$DMG" >/dev/null
	log "DMG created: $DMG"

	if [[ -n "$notary_mode" ]]; then
		notarize_file "$DMG" "DMG"
		log "verifying DMG with Gatekeeper"
		spctl -a -vvv -t open --context context:primary-signature "$DMG"
	fi

	if [[ "${VERIFY_DMG:-1}" == "1" ]]; then
		log "checking DMG contents (mount/attach)"
		MOUNT_POINT="$(mktemp -d "${TMPDIR:-/tmp}/htk-mnt.XXXXXX")"
		cleanup_paths+=("$MOUNT_POINT")
		if hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_POINT" "$DMG" >/dev/null; then
			[[ -d "$MOUNT_POINT/$APP_NAME" ]] || {
				hdiutil detach "$MOUNT_POINT" -quiet || true
				die "DMG does not contain $APP_NAME"
			}
			[[ -L "$MOUNT_POINT/Applications" ]] || {
				hdiutil detach "$MOUNT_POINT" -quiet || true
				die "DMG does not contain the /Applications symlink"
			}
			[[ -x "$MOUNT_POINT/$APP_NAME/Contents/Resources/bin/htk" ]] || {
				hdiutil detach "$MOUNT_POINT" -quiet || true
				die "bundled daemon is missing or not executable inside the DMG"
			}
			hdiutil detach "$MOUNT_POINT" -quiet
			log "DMG contents verified"
		else
			warn "could not mount $DMG for verification; run 'hdiutil verify $DMG' manually"
		fi
	fi

	if command -v shasum >/dev/null 2>&1; then
		(
			cd "$DIST_DIR"
			shasum -a 256 "$(basename "$DMG")" >"$(basename "$CHECKSUM")"
		)
		log "checksum written: $CHECKSUM"
	fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
printf '\n'
log "build summary"
printf '    app:      %s\n' "$APP"
printf '    daemon:   %s (%s)\n' "$BIN_DST" "$(/usr/bin/du -h "$BIN_DST" | awk '{print $1}')"
printf '    version:  %s (%s)\n' "$BUILD_NAME" "$BUILD_NUMBER"
printf '    identity: %s\n' "$IDENTITY"
if [[ -n "$DMG" ]]; then
	printf '    dmg:      %s\n' "$DMG"
	[[ -f "$DMG.sha256" ]] && printf '    sha256:   %s\n' "$DMG.sha256"
fi
if [[ -z "$notary_mode" ]]; then
	warn "this build is not notarized; Gatekeeper will block it on other Macs."
	warn "See docs/packaging.md for Developer ID signing, notarization and local-install steps."
fi
printf '\n'
