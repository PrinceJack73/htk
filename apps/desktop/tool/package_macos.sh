#!/usr/bin/env bash
#
# Build a self-contained macOS app bundle and DMG for the HTK desktop client.
#
#   ./apps/desktop/tool/package_macos.sh
#
# The daemon (core/crates/htk-cli, binary `htk`) is built for both Apple
# Silicon and Intel and lipo'd into a universal binary at
# Contents/Resources/bin/htk. The Flutter macOS app is already universal. The
# app bundle is signed ad-hoc by default, which is enough to run locally but
# does not satisfy Gatekeeper on other machines. Set CODESIGN_IDENTITY (and
# notarization variables) for a Developer ID build — see docs/packaging.md.
#
# Environment:
#   SKIP_BUILD=1          Reuse build/macos/Build/Products/Release/*.app and
#                         existing daemon binaries.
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
#   CARGO_TARGET_DIR=…    Honoured by cargo; release binaries are read from it.
#   DAEMON_ARCHS=…        "universal" (default: arm64 + x86_64) or "host".
#   SKIP_DMG_LAYOUT=1     Create the DMG without Finder icon/background layout.
#   VERIFY_DMG=0          Skip the mount check after creating the DMG.
#
# Artifacts (DIST_DIR):
#   htk-<version>-<build>-macos-<arch>.dmg
#   htk-<version>-<build>-macos-<arch>.dmg.sha256
#
# <arch> is "universal" for the default build and the host arch when
# DAEMON_ARCHS=host.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd "$APP_DIR/../.." && pwd -P)"
PUBSPEC="$APP_DIR/pubspec.yaml"
APP_INFO="$APP_DIR/macos/Runner/Configs/AppInfo.xcconfig"
ENTITLEMENTS="$APP_DIR/macos/Runner/Release.entitlements"
PRODUCTS_DIR="$APP_DIR/build/macos/Build/Products/Release"
DMG_ASSETS_DIR="$APP_DIR/macos/dmg"
DIST_DIR="${DIST_DIR:-$REPO_ROOT/dist}"

log() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

cleanup_paths=()
mounted_volume=""
cleanup() {
	if [[ -n "$mounted_volume" ]]; then
		hdiutil detach "$mounted_volume" -force -quiet 2>/dev/null || true
		mounted_volume=""
	fi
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

for tool in cargo flutter codesign hdiutil xcrun strip ditto lipo shasum; do
	command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done
[[ -x /usr/libexec/PlistBuddy ]] || die "missing /usr/libexec/PlistBuddy (Xcode command line tools)"
[[ -f "$PUBSPEC" ]] || die "missing $PUBSPEC"
[[ -f "$APP_INFO" ]] || die "missing $APP_INFO"
[[ -f "$ENTITLEMENTS" ]] || die "missing $ENTITLEMENTS"

HOST_ARCH="$(uname -m)"

DAEMON_ARCHS="${DAEMON_ARCHS:-universal}"
case "$DAEMON_ARCHS" in
universal)
	DAEMON_TARGETS=(aarch64-apple-darwin x86_64-apple-darwin)
	RELEASE_ARCH="universal"
	;;
host)
	DAEMON_TARGETS=()
	RELEASE_ARCH="$HOST_ARCH"
	;;
*)
	die "invalid DAEMON_ARCHS '$DAEMON_ARCHS' (expected 'universal' or 'host')"
	;;
esac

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

log "packaging HTK desktop $BUILD_NAME ($BUILD_NUMBER) for $RELEASE_ARCH"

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
# Rust targets and build
# ---------------------------------------------------------------------------
ensure_rust_target() {
	local target="$1" installed
	command -v rustup >/dev/null 2>&1 ||
		die "DAEMON_ARCHS=universal needs rustup; install it or use DAEMON_ARCHS=host"
	installed="$(rustup target list --installed 2>/dev/null || true)"
	if ! grep -qx "$target" <<<"$installed"; then
		log "installing missing Rust target $target"
		rustup target add "$target" ||
			die "could not add Rust target $target; run 'rustup target add $target' or use DAEMON_ARCHS=host"
	fi
}

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
	if ((${#DAEMON_TARGETS[@]})); then
		for target in "${DAEMON_TARGETS[@]}"; do
			ensure_rust_target "$target"
			log "building htk-cli (release) for $target"
			(
				cd "$REPO_ROOT/core"
				cargo build --release -p htk-cli --target "$target"
			)
		done
	else
		log "building htk-cli (release) for the host ($HOST_ARCH)"
		(
			cd "$REPO_ROOT/core"
			cargo build --release -p htk-cli
		)
	fi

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

# Collect the daemon slices to lipo (or the single host binary).
DAEMON_INPUTS=()
if ((${#DAEMON_TARGETS[@]})); then
	for target in "${DAEMON_TARGETS[@]}"; do
		slice="$CARGO_TARGET/$target/release/htk"
		[[ -x "$slice" ]] ||
			die "daemon binary not found at $slice (build core/crates/htk-cli --target $target first, or use DAEMON_ARCHS=host)"
		DAEMON_INPUTS+=("$slice")
	done
else
	DAEMON_SRC="$CARGO_TARGET/release/htk"
	[[ -x "$DAEMON_SRC" ]] ||
		die "daemon binary not found at $DAEMON_SRC (build core/crates/htk-cli first, or unset SKIP_BUILD)"
	DAEMON_INPUTS+=("$DAEMON_SRC")
fi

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
BIN_DIR="$APP/Contents/Resources/bin"
BIN_DST="$BIN_DIR/htk"
mkdir -p "$BIN_DIR"

if ((${#DAEMON_INPUTS[@]})); then
	LIPO_DIR="$(mktemp -d "${TMPDIR:-/tmp}/htk-lipo.XXXXXX")"
	cleanup_paths+=("$LIPO_DIR")
	log "creating universal daemon from ${#DAEMON_INPUTS[@]} slice(s)"
	lipo -create "${DAEMON_INPUTS[@]}" -output "$LIPO_DIR/htk"
	DAEMON_BUILT="$LIPO_DIR/htk"
else
	DAEMON_BUILT="${DAEMON_INPUTS[0]}"
fi

lipo -info "$DAEMON_BUILT" || warn "lipo -info failed for the daemon"

log "bundling daemon into $APP_NAME/Contents/Resources/bin/htk"
rm -f "$BIN_DST"
ditto "$DAEMON_BUILT" "$BIN_DST"
chmod 755 "$BIN_DST"

if [[ "${KEEP_SYMBOLS:-0}" == "1" ]]; then
	log "KEEP_SYMBOLS=1: not stripping the daemon"
else
	strip -x "$BIN_DST" 2>/dev/null || warn "strip failed; bundling the daemon unstripped"
fi
chmod 755 "$BIN_DST"

DAEMON_ARCHS_OUT="$(lipo -archs "$BIN_DST" 2>/dev/null || true)"
log "bundled daemon architectures: ${DAEMON_ARCHS_OUT:-unknown}"
if [[ "$RELEASE_ARCH" == "universal" ]]; then
	[[ "$DAEMON_ARCHS_OUT" == *arm64* && "$DAEMON_ARCHS_OUT" == *x86_64* ]] ||
		die "bundled daemon is not universal (lipo -archs: ${DAEMON_ARCHS_OUT:-unknown})"
fi

APP_ARCHS_OUT="$(lipo -archs "$APP_EXE" 2>/dev/null || true)"
if [[ "$RELEASE_ARCH" == "universal" && "$APP_ARCHS_OUT" != *x86_64* ]]; then
	warn "the Flutter app executable is not universal (lipo -archs: ${APP_ARCHS_OUT:-unknown}); the release DMG is still named universal because the daemon is"
fi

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
# DMG helpers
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

# Apply the Finder presentation to a mounted read-write image. Finder needs a
# GUI session, so headless CI is expected to fail here; that is not fatal and
# the image is still converted into a valid DMG below.
layout_dmg() {
	local volume="$1" app_name="$2"
	/usr/bin/osascript - "$volume" "$app_name" <<'APPLESCRIPT'
on run argv
  set volumeName to item 1 of argv
  set appName to item 2 of argv
  with timeout of 20 seconds
    tell application "Finder"
      tell disk volumeName
        open
        set current view of container window to icon view
        set toolbar visible of container window to false
        set statusbar visible of container window to false
        set the bounds of container window to {200, 120, 840, 540}
        set theViewOptions to the icon view options of container window
        set arrangement of theViewOptions to not arranged
        set icon size of theViewOptions to 128
        set text size of theViewOptions to 12
        set background picture of theViewOptions to file ".background:background.png"
        set position of item appName of container window to {150, 196}
        set position of item "Applications" of container window to {490, 196}
        close
        open
        update without registering applications
        delay 1
      end tell
    end tell
  end timeout
end run
APPLESCRIPT
}

create_styled_dmg() {
	local stage="$1" volume="$2" app_name="$3" output="$4"
	local rw_dir rw_dmg mount_point
	rw_dir="$(mktemp -d "${TMPDIR:-/tmp}/htk-dmg-rw.XXXXXX")"
	cleanup_paths+=("$rw_dir")
	rw_dmg="$rw_dir/htk-layout.dmg"
	mount_point=""

	log "creating read-write DMG for Finder layout"
	hdiutil create \
		-volname "$volume" \
		-srcfolder "$stage" \
		-fs HFS+ \
		-format UDRW \
		-ov \
		-quiet \
		"$rw_dmg" >/dev/null

	if [[ "${SKIP_DMG_LAYOUT:-0}" == "1" ]]; then
		log "SKIP_DMG_LAYOUT=1: keeping the default icon layout"
	elif [[ ! -f "$DMG_ASSETS_DIR/background.png" ]]; then
		warn "missing $DMG_ASSETS_DIR/background.png; creating an unstyled DMG"
	else
		log "attaching read-write DMG for Finder layout"
		# Finder only sees images mounted under /Volumes, so do not use a
		# custom mountpoint here (the AppleScript looks the disk up by name).
		if attach_output="$(hdiutil attach -nobrowse "$rw_dmg" 2>/dev/null)"; then
			mount_point="$(printf '%s\n' "$attach_output" | awk -F'\t' '$3 ~ /^\/Volumes\// { print $3; exit }')"
			[[ -n "$mount_point" ]] || mount_point="/Volumes/$volume"
			mounted_volume="$mount_point"
			if layout_dmg "$volume" "$app_name"; then
				log "applied Finder window/icon layout"
			else
				warn "Finder layout failed (headless session?); continuing with the default layout"
			fi
			sync
			for _ in 1 2 3 4 5; do
				if hdiutil detach "$mount_point" -quiet; then
					mounted_volume=""
					break
				fi
				sleep 1
			done
			if [[ -n "$mounted_volume" ]]; then
				warn "could not detach $mount_point cleanly; forcing it"
				hdiutil detach "$mount_point" -force -quiet 2>/dev/null || true
				mounted_volume=""
			fi
		else
			warn "could not attach the read-write DMG; continuing without Finder layout"
		fi
	fi

	log "converting DMG to compressed read-only"
	hdiutil convert "$rw_dmg" \
		-format UDZO \
		-imagekey zlib-level=9 \
		-ov \
		-quiet \
		-o "$output" >/dev/null
}

# ---------------------------------------------------------------------------
# DMG
# ---------------------------------------------------------------------------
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
	DMG="$DIST_DIR/htk-${BUILD_NAME}-${BUILD_NUMBER}-macos-${RELEASE_ARCH}.dmg"
	CHECKSUM="$DMG.sha256"
	rm -f "$DMG" "$CHECKSUM"

	STAGE="$(mktemp -d "${TMPDIR:-/tmp}/htk-dmg.XXXXXX")"
	cleanup_paths+=("$STAGE")

	log "staging $APP_NAME, an /Applications symlink and the DMG background"
	ditto "$APP" "$STAGE/$APP_NAME"
	ln -s /Applications "$STAGE/Applications"
	mkdir -p "$STAGE/.background"
	if [[ -f "$DMG_ASSETS_DIR/background.png" ]]; then
		ditto "$DMG_ASSETS_DIR/background.png" "$STAGE/.background/background.png"
	fi
	if [[ -f "$DMG_ASSETS_DIR/background@2x.png" ]]; then
		ditto "$DMG_ASSETS_DIR/background@2x.png" "$STAGE/.background/background@2x.png"
	fi
	# Hidden in Finder; still addressable for the background picture alias.
	chflags hidden "$STAGE/.background" 2>/dev/null || true

	create_styled_dmg "$STAGE" "HTK $BUILD_NAME" "$APP_NAME" "$DMG"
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
			mounted_volume="$MOUNT_POINT"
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
			[[ -f "$MOUNT_POINT/.background/background.png" ]] ||
				warn "DMG has no background image (created without layout assets?)"
			hdiutil detach "$MOUNT_POINT" -quiet
			mounted_volume=""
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
printf '    daemon:   %s (%s; %s)\n' \
	"$BIN_DST" \
	"$(/usr/bin/du -h "$BIN_DST" | awk '{print $1}')" \
	"${DAEMON_ARCHS_OUT:-unknown archs}"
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
