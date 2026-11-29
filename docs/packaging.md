# macOS packaging

`apps/desktop/tool/package_macos.sh` builds the desktop app and the `htk`
daemon, bundles them into one `.app`, signs it (ad-hoc by default), and wraps
the result in a compressed DMG with a SHA-256 checksum.

This is a release-engineering path only: it does not change app code, and the
same bundle layout is used by both unsigned and Developer ID builds.

```sh
# Unsigned, runnable locally
apps/desktop/tool/package_macos.sh

# or
make package-macos
```

Artifacts land in `dist/`:

```
dist/htk-0.1.0-1-macos-arm64.dmg
dist/htk-0.1.0-1-macos-arm64.dmg.sha256
```

## Bundle layout

```
htk_desktop.app/
├── Contents/
│   ├── Info.plist                     # version stamped from pubspec.yaml
│   ├── MacOS/htk_desktop              # Flutter runner
│   ├── Frameworks/…                   # Flutter engine + App.framework
│   ├── Resources/
│   │   ├── flutter_assets/…           # Dart assets (Monaco is bundled)
│   │   └── bin/
│   │       └── htk                    # bundled daemon, mode 0755
│   └── _CodeSignature/…
└── …
```

The DMG contains `htk_desktop.app` plus an `Applications` symlink, so it can be
dragged into `/Applications`.

### Daemon path contract

The app launches the daemon from:

```
<app bundle>/Contents/Resources/bin/htk
```

The script always creates that path, marks it executable, and strips it unless
`KEEP_SYMBOLS=1`. The daemon is the same `htk` binary as `cargo build --release
-p htk-cli`, built for the host architecture (no universal binary yet).

`HTK_BIN` still overrides the lookup for development; the app falls back to the
usual PATH locations when no bundled daemon is present. Builds produced before
the app-shell daemon-lookup change can be pointed at the bundle explicitly:

```sh
HTK_BIN="/Applications/htk_desktop.app/Contents/Resources/bin/htk" \
  open -a htk_desktop
```

## Versioning

`pubspec.yaml` is the source of truth:

```yaml
version: 0.1.0+1   # CFBundleShortVersionString=0.1.0, CFBundleVersion=1
```

`flutter build macos --build-name/--build-number` receives these values, the
built `Info.plist` is stamped again with `PlistBuddy`, and
`macos/Runner/Configs/AppInfo.xcconfig` is updated in place
(`FLUTTER_BUILD_NAME`, `FLUTTER_BUILD_NUMBER`) so a plain Xcode build stays in
sync. Override without editing the file via `BUILD_NAME` / `BUILD_NUMBER`.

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
copy happen before signing).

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

The script stages the app and an `/Applications` symlink in a temporary
directory, then creates a compressed (UDZO, HFS+) image:

```sh
hdiutil create -volname "HTK 0.1.0" -srcfolder <stage> -fs HFS+ \
  -format UDZO -ov dist/htk-0.1.0-1-macos-arm64.dmg
hdiutil verify dist/htk-0.1.0-1-macos-arm64.dmg
```

By default it also mounts the image read-only and checks that the app, the
daemon at `Contents/Resources/bin/htk` and the `Applications` symlink are
present (`VERIFY_DMG=0` skips this). A `.sha256` file is written next to the DMG.

## Verification

```sh
# Signature (ad-hoc or Developer ID)
codesign --verify --deep --strict --verbose=2 \
  "apps/desktop/build/macos/Build/Products/Release/htk_desktop.app"

# What was signed and with which identity
codesign -dv --verbose=4 \
  "apps/desktop/build/macos/Build/Products/Release/htk_desktop.app"

# The bundled daemon is executable and reports the workspace version
"apps/desktop/build/macos/Build/Products/Release/htk_desktop.app/Contents/Resources/bin/htk" --version

# Image integrity and contents
hdiutil verify dist/htk-0.1.0-1-macos-arm64.dmg
hdiutil attach -nobrowse -readonly dist/htk-0.1.0-1-macos-arm64.dmg
ls "/Volumes/HTK 0.1.0"
hdiutil detach "/Volumes/HTK 0.1.0"

# Checksum
(cd dist && shasum -a 256 -c htk-0.1.0-1-macos-arm64.dmg.sha256)

# Gatekeeper (notarized Developer ID builds only)
spctl -a -vvv -t open --context context:primary-signature \
  dist/htk-0.1.0-1-macos-arm64.dmg
```

Gatekeeper assessment of a notarized app after installation:

```sh
spctl -a -vvv "/Applications/htk_desktop.app"
```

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
| `SKIP_BUILD=1` | Reuse the existing `.app` and `core/target/release/htk` |
| `SKIP_DMG=1` | Stop after signing (notarizes a zip if credentials are set) |
| `KEEP_SYMBOLS=1` | Do not `strip -x` the bundled daemon |
| `BUILD_NAME`, `BUILD_NUMBER` | Override the pubspec version |
| `DIST_DIR` | Output directory (default `dist/`) |
| `CARGO_TARGET_DIR` | Honoured; the binary is read from its `release/` |
| `VERIFY_DMG=0` | Skip the DMG mount check |

- The script is macOS-only and exits with a clear error on other hosts.
- It produces host-architecture binaries only (`arm64` on Apple Silicon, `x86_64`
  on Intel); no universal build is produced yet.
- `cargo build --release -p htk-cli` builds the daemon from source; the app does
  not download or update it at runtime.
- The app is not sandboxed and has no auto-update, tray/login-item or Sparkle
  integration. Those are separate tracks.

CI usage is in `.github/workflows/release-macos.yml` (manual dispatch). The
unsigned path needs no secrets; pass signing/notarization values as repository
secrets only if a signed release is required.
