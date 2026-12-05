# macOS packaging

`apps/desktop/tool/package_macos.sh` builds the desktop app and a universal
`htk` daemon, bundles them into one `.app`, signs it (ad-hoc by default), and
wraps the result in a styled compressed DMG with a SHA-256 checksum.

This is a release-engineering path only: it does not change app code, and the
same bundle layout is used by both unsigned and Developer ID builds.

```sh
# Unsigned, runnable locally (ad-hoc signature)
apps/desktop/tool/package_macos.sh

# or
make package-macos
make package-macos-unsigned   # explicit ad-hoc alias
```

Artifacts land in `dist/`:

```
dist/htk-0.10.18-40-macos-universal.dmg
dist/htk-0.10.18-40-macos-universal.dmg.sha256
```

The architecture suffix is `universal` for the default build and the host arch
(`arm64`, `x86_64`) when `DAEMON_ARCHS=host` is set.

## Bundle layout

```
htk_desktop.app/
├── Contents/
│   ├── Info.plist                     # version stamped from pubspec.yaml
│   ├── MacOS/htk_desktop              # Flutter runner (universal)
│   ├── Frameworks/…                   # Flutter engine + App.framework
│   ├── Resources/
│   │   ├── Assets.car                 # AppIcon + StatusIcon template glyph
│   │   ├── flutter_assets/…           # Dart assets (Monaco is bundled)
│   │   └── bin/
│   │       └── htk                    # universal daemon, mode 0755
│   └── _CodeSignature/…
└── …
```

The DMG contains `htk_desktop.app`, an `Applications` symlink and a hidden
`.background` folder with the window background, so the app can be dragged
into `/Applications`.

### Daemon path contract

The app launches the daemon from:

```
<app bundle>/Contents/Resources/bin/htk
```

The script always creates that path, marks it executable, and strips the
slices unless `KEEP_SYMBOLS=1`. The daemon is built from
`core/crates/htk-cli` for both `aarch64-apple-darwin` and
`x86_64-apple-darwin` and `lipo`'d into one universal binary, matching the
universal Flutter macOS app.

The script reads `rustup target list --installed`, adds a missing target with
`rustup target add`, and fails with the exact command to run if that is not
possible. `DAEMON_ARCHS=host` skips cross-compilation and produces a
host-architecture app/daemon (useful when only one Rust target is installed).

`HTK_BIN` still overrides the lookup for development; the app falls back to
the usual PATH locations when no bundled daemon is present. Builds produced
before the app-shell daemon-lookup change can be pointed at the bundle
explicitly:

```sh
HTK_BIN="/Applications/htk_desktop.app/Contents/Resources/bin/htk" \
  open -a htk_desktop
```

## Versioning

`pubspec.yaml` is the source of truth:

```yaml
version: 0.10.18+40   # CFBundleShortVersionString=0.10.18, CFBundleVersion=40
```

`flutter build macos --build-name/--build-number` receives these values, the
built `Info.plist` is stamped again with `PlistBuddy`, and
`macos/Runner/Configs/AppInfo.xcconfig` is updated in place
(`FLUTTER_BUILD_NAME`, `FLUTTER_BUILD_NUMBER`) so a plain Xcode build stays in
sync. `apps/desktop/test/app_version_test.dart` checks pubspec, the Dart
constants and the xcconfig agree. Override without editing the file via
`BUILD_NAME` / `BUILD_NUMBER`.

## Brand assets

The app icon, the menu-bar template glyph and the DMG background are generated
from the "Obsidian & Signal" dark tokens in `docs/design/tokens.json` by a
checked-in Swift/CoreGraphics script (no new packages):

```sh
make brand-assets
# or
swift apps/desktop/tool/generate_brand_assets.swift
```

It writes:

- `macos/Runner/Assets.xcassets/AppIcon.appiconset/app_icon_{16,32,64,128,256,512,1024}.png`
  plus the `Contents.json` 1×/2× mappings: a hexagon + diamond mark in signal
  lime on the dark canvas, inset on the standard macOS rounded-square tile.
- `macos/Runner/Assets.xcassets/StatusIcon.imageset/StatusIcon{,@2x}.png`, a
  monochrome glyph with template rendering intent. `ShellBridge` loads it for
  the status item and keeps `isTemplate = true`, so macOS applies the menu-bar
  tint.
- `macos/dmg/background.png` (640×420) and `background@2x.png` (1280×840):
  dark canvas, hairlines, signal arrow and the "Drag HTK to Applications" cue,
  aligned with the Finder icon positions used by the packaging script.

`--icons-only` and `--dmg-only` limit the run. The PNGs are checked in, so a
normal build does not need to regenerate them.

## Signing

### Ad-hoc (default)

Without `CODESIGN_IDENTITY`, the script signs the nested daemon and the app with
`-` (ad-hoc) and the release entitlements, **without** the hardened runtime:

```sh
codesign --force --sign - Contents/Resources/bin/htk
codesign --force --sign - \
  --entitlements macos/Runner/Release.entitlements htk_desktop.app
codesign --verify --deep --strict htk_desktop.app
```

The hardened runtime (`--options runtime`) must not be used with an ad-hoc app:
it enables library validation, and each ad-hoc binary has its own identity, so
dyld refuses to load the Flutter frameworks (`different Team IDs`) and the app
dies before `main()` — Finder reports a launch failure and no daemon starts.
Only the Developer ID path below enables the runtime.

Ad-hoc signatures are only valid on the machine that built them. They do **not**
satisfy Gatekeeper elsewhere, cannot be notarized, and are invalidated by any
change to the bundle after signing (which is why the version stamp and daemon
lipo/copy happen before signing).

### Developer ID

```sh
CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
  apps/desktop/tool/package_macos.sh
```

A Developer ID signature adds a secure timestamp (`--timestamp`) so it remains
valid after the certificate expires. `codesign --verify --deep --strict` runs in
both modes.

The release entitlements keep the App Sandbox off (the proxy needs `~/.htk`,
outbound networking and the system proxy) and retain `network.client`. This is
intentional for the current local-proxy architecture; revisit before Mac App
Store distribution, which is not supported.

## Notarization

Notarization requires a Developer ID signature and Apple credentials. The script
accepts either a stored `notarytool` keychain profile or explicit credentials:

```sh
# Preferred: store credentials once
xcrun notarytool store-credentials HTK_NOTARY \
  --apple-id "you@example.com" --team-id TEAMID --password "app-specific-password"

CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
NOTARY_PROFILE=HTK_NOTARY \
  apps/desktop/tool/package_macos.sh
```

or:

```sh
CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
APPLE_ID="you@example.com" \
TEAM_ID="TEAMID" \
NOTARY_PASSWORD="app-specific-password" \
  apps/desktop/tool/package_macos.sh
```

When notarization variables are present the script runs:

```sh
xcrun notarytool submit <dmg> --wait …   # profile or apple-id/team-id/password
xcrun stapler staple <dmg>
xcrun stapler validate <dmg>
spctl -a -vvv -t open --context context:primary-signature <dmg>
```

With `SKIP_DMG=1` it notarizes a temporary zip of the app and staples the app
instead, so the `.app` can be shipped directly.

A missing or partial credential set is a hard error rather than a silently
unsigned release. Notarization needs network access and typically takes a few
minutes.

## DMG creation

The script stages the app, the `/Applications` symlink and a hidden
`.background` folder, creates a read-write HFS+ image, asks Finder to apply the
presentation, detaches it and converts it to a compressed read-only image:

```
hdiutil create -volname "HTK 0.10.18" -srcfolder <stage> -fs HFS+ -format UDRW
hdiutil attach <rw.dmg>
osascript …   # window bounds, icon size/positions, background picture
hdiutil detach
hdiutil convert <rw.dmg> -format UDZO -imagekey zlib-level=9 -o dist/…
hdiutil verify dist/…
```

The Finder layout is:

| Element | Value |
|---|---|
| Window bounds | `{200, 120, 840, 540}` (640×420) |
| App icon | `{150, 196}` |
| Applications icon | `{490, 196}` |
| Icon size / text | 128 px / 12 pt |
| Background | `.background/background.png` (+ `@2x`) |

Finder needs a GUI session (and Automation permission for the terminal or CI
runner). The Apple event is capped at 20 seconds; when it fails, the script
warns, skips the layout and still produces a valid DMG (the default icon
positions apply). `SKIP_DMG_LAYOUT=1` forces that path deliberately. A missing
background asset is likewise a warning, not an error.

By default the script also mounts the finished image read-only and checks that
the app, the daemon at `Contents/Resources/bin/htk` and the `Applications`
symlink are present (`VERIFY_DMG=0` skips this). A `.sha256` file is written
next to the DMG.

## Verification

```sh
# Signature (ad-hoc or Developer ID)
codesign --verify --deep --strict --verbose=2 \
  "apps/desktop/build/macos/Build/Products/Release/htk_desktop.app"

# What was signed and with which identity
codesign -dv --verbose=4 \
  "apps/desktop/build/macos/Build/Products/Release/htk_desktop.app"

# Both "universal" binaries
lipo -info \
  "apps/desktop/build/macos/Build/Products/Release/htk_desktop.app/Contents/MacOS/htk_desktop"
lipo -info \
  "apps/desktop/build/macos/Build/Products/Release/htk_desktop.app/Contents/Resources/bin/htk"

# The bundled daemon is executable and reports the workspace version
"apps/desktop/build/macos/Build/Products/Release/htk_desktop.app/Contents/Resources/bin/htk" --version

# Icon is compiled into the asset catalog (AppIcon/StatusIcon entries)
xcrun assetutil --info \
  "apps/desktop/build/macos/Build/Products/Release/htk_desktop.app/Contents/Resources/Assets.car" |
  grep -E 'AppIcon|StatusIcon'

# Image integrity and contents
hdiutil verify dist/htk-0.10.18-40-macos-universal.dmg
hdiutil attach -nobrowse -readonly dist/htk-0.10.18-40-macos-universal.dmg
ls "/Volumes/HTK 0.10.18"
hdiutil detach "/Volumes/HTK 0.10.18"

# Checksum
(cd dist && shasum -a 256 -c htk-0.10.18-40-macos-universal.dmg.sha256)

# Gatekeeper (notarized Developer ID builds only)
spctl -a -vvv -t open --context context:primary-signature \
  dist/htk-0.10.18-40-macos-universal.dmg
```

### Automated release verification

`apps/desktop/tool/verify_release.sh` checks a finished image (defaulting to the
newest `dist/htk-*-macos-*.dmg`):

```sh
apps/desktop/tool/verify_release.sh
apps/desktop/tool/verify_release.sh /path/to/htk-0.10.18-40-macos-universal.dmg
```

It verifies the adjacent `.sha256`, runs `hdiutil verify`, mounts the image
read-only and detaches it even when a check fails, then checks for exactly one
`.app`, the `/Applications` symlink, `Contents/Resources/bin/htk`, and the
`Info.plist`/`AppInfo.xcconfig` versions against `pubspec.yaml`. It also runs the
bundled `htk --version` and compares it with the workspace version. Each check
prints PASS/FAIL and the script exits non-zero on any failure. Gatekeeper and
notarization checks still apply separately to shared builds.

Gatekeeper assessment of a notarized app after installation:

```sh
spctl -a -vvv "/Applications/htk_desktop.app"
```

## Soak testing

`apps/desktop/tool/soak.sh` starts a temporary daemon and local origin and
drives proxied requests through them. It samples the session total and capture
file after each chunk (both must grow monotonically), checks the daemon's RSS
with `ps -o rss` against `HTK_SOAK_RSS_MB`, and after the load re-runs a status
RPC, pause/resume and one live request to catch a crash or desync.

```sh
apps/desktop/tool/soak.sh                       # 2,000 requests, ~10 s
HTK_SOAK_REQUESTS=10000 apps/desktop/tool/soak.sh
```

The default is a bounded local gate, not an endurance run. The 1 GB/24 h mode
paces ~1,024 requests of 1 MiB with one in flight:

```sh
HTK_SOAK_REQUESTS=0 \
HTK_SOAK_DURATION_SECS=86400 \
HTK_SOAK_INTERVAL_MS=84375 \
HTK_SOAK_CONCURRENCY=1 \
HTK_SOAK_PAYLOAD_BYTES=1048576 \
  apps/desktop/tool/soak.sh
```

`HTK_SOAK_REQUESTS=0` runs until `HTK_SOAK_DURATION_SECS` elapses; concurrency
above 1 removes the pacing guarantee. The temporary origin is a threaded
HTTP/1.1 keep-alive server (`tool/serve_origin.py`) so the daemon's pooled
upstream connections stay valid during concurrent local runs.

## Installing an unsigned build

An unsigned/ad-hoc build is fine on the build machine and can be run elsewhere
with an explicit override:

1. Open the DMG and drag `htk_desktop.app` into `/Applications`.
2. Right-click the app and choose **Open**, then confirm **Open** (macOS 15+
   also exposes this under **System Settings → Privacy & Security → Open
   Anyway** after the first blocked launch).
3. Or remove the quarantine attribute:

   ```sh
   xattr -dr com.apple.quarantine "/Applications/htk_desktop.app"
   ```

`xattr` bypasses Gatekeeper for that copy: only do this for artifacts you built
yourself or whose SHA-256 you verified against a trusted source. It provides no
malware protection and must be repeated after replacing the app. Prefer a
Developer ID + notarized build for anything shared with other people.

## Other env vars and limits

| Variable | Effect |
|---|---|
| `SKIP_BUILD=1` | Reuse the existing `.app` and daemon slice(s) |
| `SKIP_DMG=1` | Stop after signing (notarizes a zip if credentials are set) |
| `SKIP_DMG_LAYOUT=1` | Create the DMG without Finder icon/background layout |
| `KEEP_SYMBOLS=1` | Do not `strip -x` the bundled daemon |
| `DAEMON_ARCHS=universal` | Build arm64 + x86_64 and lipo (default) |
| `DAEMON_ARCHS=host` | Build only the host architecture |
| `BUILD_NAME`, `BUILD_NUMBER` | Override the pubspec version |
| `DIST_DIR` | Output directory (default `dist/`) |
| `CARGO_TARGET_DIR` | Honoured; slices are read from `<dir>/<target>/release/` |
| `VERIFY_DMG=0` | Skip the DMG mount check |

- The script is macOS-only and exits with a clear error on other hosts.
- It produces a universal app/daemon by default; `DAEMON_ARCHS=host` is the
  single-architecture escape hatch. Cross-compiling requires the Rust targets
  (`rustup target add aarch64-apple-darwin x86_64-apple-darwin`); the script
  adds missing ones when rustup is available.
- `cargo build --release -p htk-cli` builds the daemon from source; the app does
  not download or update it at runtime.
- The app is not sandboxed and has no auto-update/Sparkle integration. It does
  have a menu-bar status item, menu-bar mode, close-to-tray and an
  `SMAppService` launch-at-login toggle.
- CI usage is in `.github/workflows/release-macos.yml` (manual dispatch). The
  unsigned path needs no secrets; pass signing/notarization values as repository
  secrets only if a signed release is required.
