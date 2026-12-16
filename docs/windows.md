# Windows app

HTK ships a native Windows x64 desktop app: the same Flutter UI as macOS in a
Win32 runner, with the `htk` daemon (`htk.exe`) bundled beside
`htk_desktop.exe`. Launching the app starts the daemon on
`127.0.0.1:8090` (`--grpc`) unless one is already listening; proxy traffic is
served on `127.0.0.1:8081` and the direct HTTP/3 endpoint on
`127.0.0.1:8443`.

## Build and package

Requirements:

- Flutter SDK with Windows desktop support and Visual Studio C++ tools
- Rust MSVC toolchain (`stable-x86_64-pc-windows-msvc`; the build script
  selects it when installed, even if the default host is GNU)
- `protoc` for `htk-proto`: `winget install Google.Protobuf`, or point
  `PROTOC` at `protoc.exe`

From the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File apps\desktop\tool\build_windows.ps1
```

The script:

1. Builds `core\target\release\htk.exe` (`cargo build --release -p htk-cli`).
2. Builds `apps\desktop\build\windows\x64\runner\Release\htk_desktop.exe`
   (`flutter build windows --release`). CMake copies `htk.exe` beside it.
3. Packages `dist\htk-<version>-windows-x64\` and a zip with the same name
   (use `-NoPackage` to skip this step).

The generated Windows runner can also be built directly with
`flutter build windows --release` once `core\target\release\htk.exe` exists.
To use another daemon path, pass `-DHTK_DAEMON_BIN=<path>` through CMake.

## Run

Run `htk_desktop.exe` from the Release folder or extracted zip. On first run
the setup card guides you through the three steps:

1. **Daemon** — managed automatically by the app.
2. **HTTPS certificate** — **Trust CA** adds the capture CA to the Windows
   `CurrentUser\Root` store. Windows shows its normal Security Warning; confirm
   it to trust the CA. **Remove trust** removes it again (with a confirmation).
3. **System proxy** — **Enable** sets the per-user WinINet proxy in
   `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`
   (`ProxyEnable`, `ProxyServer=http=127.0.0.1:8081;https=127.0.0.1:8081`) and
   broadcasts the change to WinINet. No administrator prompt is needed.

The app remembers whether it enabled the proxy; closing it (or choosing
**Quit HTK** from the tray) turns the proxy back off and stops a daemon it
started. A daemon started outside the app is reused and never killed. If the
proxy is left on after the process is force-killed, recover from the release
folder:

```powershell
.\htk.exe system-proxy off
```

Local state lives under `%USERPROFILE%\.htk` (`config.json`, `rules.json`,
`capture.jsonl`, `store\`, `ca\`, `daemon-token`, `app.log`,
`daemon.managed.log`), matching the CLI and macOS layout.

## Windows integration

- **Runner** (`apps/desktop/windows`): generated Flutter Windows shell,
  customized with the HTK icon, 1280x820 centered window (minimum 960x600),
  title "HTK", and version metadata from `pubspec.yaml`.
- **Native shell bridge** (`windows/runner/shell_bridge.cpp`, channel
  `htk/shell`): notification-area icon and menu (Open, Pause/Resume, Toggle
  system proxy, Launch at login, Close to tray, Quit), close-to-tray, per-user
  launch-at-login under `HKCU\...\Run`, DWM title-bar appearance, and secrets
  in Windows Credential Manager (`CredWriteW`/`CredReadW`/`CredDeleteW`).
- **System integration** (`lib/src/platform/windows_system.dart`): WinINet
  registry proxy reads/writes via `reg.exe`, WinINet refresh via PowerShell
  P/Invoke, and CA trust checks/updates with `certutil -user`.
- **Cross-platform paths** (`lib/src/platform/platform_paths.dart`): resolve
  `HOME`, `USERPROFILE`, or `HOMEDRIVE`+`HOMEPATH` so stores, exports, the
  daemon supervisor and the gRPC token client work on Windows.
- **Daemon/CLI**: randomness uses `getrandom`/`OsRng` (no `/dev/urandom`
  dependency), and `htk system-proxy on|off` now works on Windows as well as
  macOS.

## Tests

```powershell
cd apps\desktop
flutter test test\windows_system_test.dart test\windows_support_test.dart test\platform_paths_test.dart
```

The full `flutter test` suite was authored on macOS; a handful of golden and
path-separator assertions still assume `/` separators when run on Windows.

## Known gaps

- WebView-hosted surfaces have no Windows host in this dependency set:
  `webview_flutter` supplies only Android/iOS/macOS implementations here, so
  plugin hook execution (`Run plugin`, `View with plugin`, `Export with
  plugin`, automatic API transforms) and Monaco editors (capture Body → Edit;
  API Raw/JSON/GraphQL body and GraphQL query/variables editors) are not
  available on Windows yet. Plugin registry management and the plain-text API
  fields, body viewers, multipart/Base64 bodies, runner, imports/exports and
  all capture/rules/session tooling still work.
- The macOS "Menu bar mode" (hide Dock icon) has no Windows equivalent and is
  hidden on Windows; the tray icon and Close to tray are supported instead.
- Direct HTTP/3 clients still connect to `https://127.0.0.1:8443` explicitly;
  HTTP/3 cannot be routed through the system HTTP proxy on any platform.

See [`windows-manual-testing.md`](windows-manual-testing.md) for the complete
Windows feature test guide with per-case steps, expected results and local
test-origin/import samples. Video walkthrough scripts are under
[`video-scripts/`](video-scripts/README.md).
