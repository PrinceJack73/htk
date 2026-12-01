#!/usr/bin/env bash
# Verify a packaged macOS DMG end to end.
#
#   apps/desktop/tool/verify_release.sh [path/to/htk-<ver>-<build>-macos-<arch>.dmg]
#
# With no argument, the newest dist/htk-*-macos-*.dmg is used. Checks:
#   - adjacent .sha256 exists and matches
#   - hdiutil verify succeeds
#   - the image mounts read-only and contains one .app, an /Applications
#     symlink and Contents/Resources/bin/htk
#   - Info.plist and AppInfo.xcconfig match pubspec.yaml, and the bundled
#     daemon reports the workspace version
# The image is always detached, even when a check fails.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd "$APP_DIR/../.." && pwd -P)"
PUBSPEC="$APP_DIR/pubspec.yaml"
APP_INFO="$APP_DIR/macos/Runner/Configs/AppInfo.xcconfig"
WORKSPACE_CARGO="$REPO_ROOT/core/Cargo.toml"
PLISTBUDDY="/usr/libexec/PlistBuddy"

die() {
  printf 'error: %s\n' "$*" >&2
  exit 2
}

usage() {
  sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

[[ "$(uname -s)" == "Darwin" ]] ||
  die "release verification requires macOS (found $(uname -s))"
for tool in hdiutil shasum; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done
[[ -x "$PLISTBUDDY" ]] || die "missing $PLISTBUDDY (Xcode command line tools)"
[[ -f "$PUBSPEC" ]] || die "missing $PUBSPEC"
[[ -f "$APP_INFO" ]] || die "missing $APP_INFO"
[[ -f "$WORKSPACE_CARGO" ]] || die "missing $WORKSPACE_CARGO"

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

DMG="${1:-}"
if [[ -z "$DMG" ]]; then
  shopt -s nullglob
  candidates=("$REPO_ROOT"/dist/htk-*-macos-*.dmg)
  shopt -u nullglob
  ((${#candidates[@]})) ||
    die "no dist/htk-*-macos-*.dmg found; pass a DMG path or build one with tool/package_macos.sh"
  DMG="$(ls -t "${candidates[@]}" | head -n 1)"
fi
[[ -f "$DMG" ]] || die "DMG not found: $DMG"
DMG="$(cd "$(dirname "$DMG")" && pwd -P)/$(basename "$DMG")"
SHA_FILE="$DMG.sha256"

# ---------------------------------------------------------------------------
# Expected versions
# ---------------------------------------------------------------------------
PUBSPEC_VERSION="$(sed -nE 's/^version:[[:space:]]*([^[:space:]#]+).*/\1/p' "$PUBSPEC" | head -n 1)"
[[ -n "$PUBSPEC_VERSION" ]] || die "could not read a version from $PUBSPEC"
EXPECTED_NAME="${PUBSPEC_VERSION%%+*}"
if [[ "$PUBSPEC_VERSION" == *+* ]]; then
  EXPECTED_BUILD="${PUBSPEC_VERSION#*+}"
else
  EXPECTED_BUILD="1"
fi

XCCONFIG_NAME="$(sed -nE 's/^[[:space:]]*FLUTTER_BUILD_NAME[[:space:]]*=[[:space:]]*//p' "$APP_INFO" | head -n 1 | tr -d '[:space:]')"
XCCONFIG_BUILD="$(sed -nE 's/^[[:space:]]*FLUTTER_BUILD_NUMBER[[:space:]]*=[[:space:]]*//p' "$APP_INFO" | head -n 1 | tr -d '[:space:]')"

WORKSPACE_VERSION="$(awk '
  /^\[workspace.package\]/ { section = 1; next }
  /^\[/ { section = 0 }
  section && /^version[[:space:]]*=/ {
    value = $0
    sub(/^[^=]*=[[:space:]]*/, "", value)
    gsub(/["[:space:]]/, "", value)
    print value
    exit
  }
' "$WORKSPACE_CARGO")"
[[ -n "$WORKSPACE_VERSION" ]] || die "could not read the workspace version from $WORKSPACE_CARGO"

# ---------------------------------------------------------------------------
# Check helpers
# ---------------------------------------------------------------------------
total=0
failures=0

pass() {
  printf 'PASS  %s\n' "$1"
  total=$((total + 1))
}

fail() {
  printf 'FAIL  %s\n' "$1" >&2
  total=$((total + 1))
  failures=$((failures + 1))
}

report() {
  local status="$1" label="$2" detail="${3:-}"
  if [[ "$status" == "0" ]]; then
    if [[ -n "$detail" ]]; then
      pass "$label ($detail)"
    else
      pass "$label"
    fi
  else
    if [[ -n "$detail" ]]; then
      fail "$label ($detail)"
    else
      fail "$label"
    fi
  fi
}

MNT="$(mktemp -d "${TMPDIR:-/tmp}/htk-verify.XXXXXX")"
MNT="$(cd "$MNT" && pwd -P)"
ATTACHED=0
cleanup() {
  if [[ "$ATTACHED" == "1" ]]; then
    hdiutil detach "$MNT" -force -quiet 2>/dev/null || true
    ATTACHED=0
  fi
  rmdir "$MNT" 2>/dev/null || true
}
trap cleanup EXIT

printf 'Verifying %s\n' "$DMG"
printf 'Expected app %s (%s), workspace daemon %s\n\n' \
  "$EXPECTED_NAME" "$EXPECTED_BUILD" "$WORKSPACE_VERSION"

# ---------------------------------------------------------------------------
# Image and checksum
# ---------------------------------------------------------------------------
if [[ -f "$SHA_FILE" ]]; then
  if (cd "$(dirname "$DMG")" && shasum -a 256 -c "$(basename "$SHA_FILE")" >/dev/null 2>&1); then
    report 0 "SHA-256 matches $(basename "$SHA_FILE")"
  else
    report 1 "SHA-256 does not match $(basename "$SHA_FILE")"
  fi
else
  report 1 "missing checksum $SHA_FILE"
fi

if hdiutil verify "$DMG" >/dev/null 2>&1; then
  report 0 "hdiutil verify"
else
  report 1 "hdiutil verify"
fi

if hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG" >/dev/null 2>&1; then
  ATTACHED=1
  report 0 "mounted read-only"
else
  report 1 "could not mount the DMG read-only"
fi

if [[ "$ATTACHED" == "1" ]]; then
  MOUNT_LINE="$(mount | grep " on $MNT " || true)"
  if [[ "$MOUNT_LINE" == *"read-only"* ]]; then
    report 0 "volume is read-only"
  else
    report 1 "volume is not read-only" "${MOUNT_LINE:-no mount entry}"
  fi

  APP_COUNT="$(find "$MNT" -maxdepth 1 -type d -name '*.app' | wc -l | tr -d ' ')"
  APP="$(find "$MNT" -maxdepth 1 -type d -name '*.app' | head -n 1)"
  if [[ "$APP_COUNT" == "1" && -d "$APP" ]]; then
    report 0 "app bundle present" "$(basename "$APP")"
  else
    report 1 "exactly one app bundle present" "$APP_COUNT found"
  fi

  if [[ -n "$APP" && -d "$APP" ]]; then
    if [[ -L "$MNT/Applications" ]]; then
      TARGET="$(readlink "$MNT/Applications")"
      report 0 "/Applications symlink present" "$TARGET"
    else
      report 1 "/Applications symlink present"
    fi

    HTK="$APP/Contents/Resources/bin/htk"
    if [[ -x "$HTK" ]]; then
      report 0 "bundled htk executable present" "$HTK"
    else
      report 1 "bundled htk executable present" "$HTK"
    fi

    PLIST="$APP/Contents/Info.plist"
    if [[ -f "$PLIST" ]]; then
      report 0 "Info.plist present"
      APP_NAME="$("$PLISTBUDDY" -c 'Print :CFBundleShortVersionString' "$PLIST" 2>/dev/null | tr -d '[:space:]')"
      APP_BUILD="$("$PLISTBUDDY" -c 'Print :CFBundleVersion' "$PLIST" 2>/dev/null | tr -d '[:space:]')"

      if [[ "$APP_NAME" == "$EXPECTED_NAME" && "$APP_BUILD" == "$EXPECTED_BUILD" ]]; then
        report 0 "Info.plist version matches pubspec.yaml" "$APP_NAME ($APP_BUILD)"
      else
        report 1 "Info.plist version matches pubspec.yaml" \
          "plist $APP_NAME ($APP_BUILD), pubspec $EXPECTED_NAME ($EXPECTED_BUILD)"
      fi
    else
      report 1 "Info.plist present"
    fi

    if [[ "$XCCONFIG_NAME" == "$EXPECTED_NAME" && "$XCCONFIG_BUILD" == "$EXPECTED_BUILD" ]]; then
      report 0 "AppInfo.xcconfig matches pubspec.yaml" \
        "$XCCONFIG_NAME ($XCCONFIG_BUILD)"
    else
      report 1 "AppInfo.xcconfig matches pubspec.yaml" \
        "xcconfig $XCCONFIG_NAME ($XCCONFIG_BUILD), pubspec $EXPECTED_NAME ($EXPECTED_BUILD)"
    fi

    if [[ "$EXPECTED_NAME" == "$WORKSPACE_VERSION" ]]; then
      report 0 "workspace daemon version matches the app" "$WORKSPACE_VERSION"
    else
      report 1 "workspace daemon version matches the app" \
        "workspace $WORKSPACE_VERSION, app $EXPECTED_NAME"
    fi

    if [[ -x "$HTK" ]]; then
      BUNDLED_VERSION="$("$HTK" --version 2>/dev/null | awk '{print $NF}' | head -n 1)"
      if [[ "$BUNDLED_VERSION" == "$WORKSPACE_VERSION" ]]; then
        report 0 "bundled htk --version matches the workspace" "$BUNDLED_VERSION"
      else
        report 1 "bundled htk --version matches the workspace" \
          "reported '${BUNDLED_VERSION:-none}', expected $WORKSPACE_VERSION"
      fi
    fi
  fi
fi

# Detach before printing the summary so a failure here cannot hide it.
if [[ "$ATTACHED" == "1" ]]; then
  if hdiutil detach "$MNT" -quiet >/dev/null 2>&1; then
    ATTACHED=0
    report 0 "detached cleanly"
  else
    hdiutil detach "$MNT" -force -quiet >/dev/null 2>&1 || true
    ATTACHED=0
    report 1 "detached cleanly (forced)"
  fi
fi

printf '\n'
if ((failures == 0)); then
  printf 'PASS  %s verified (%d checks)\n' "$(basename "$DMG")" "$total"
  exit 0
fi
printf 'FAIL  %d of %d checks failed for %s\n' \
  "$failures" "$total" "$(basename "$DMG")" >&2
exit 1
