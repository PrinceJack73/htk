# Self-contained macOS app shell

The desktop app bundles and supervises its own daemon, offers a menu-bar entry
point, and can start at login. This document covers the semantics and the
manual checks that automated tests cannot perform (real status item, login item
registration, Dock visibility).

## Bundled daemon

Packaging contract: the release `.app` ships the CLI at

```
htk_desktop.app/Contents/Resources/bin/htk
```

`DaemonSupervisor` (`apps/desktop/lib/src/daemon/daemon_supervisor.dart`)
resolves it from `Platform.resolvedExecutable`:
`…/Contents/MacOS/<exe>` → `…/Contents/Resources/bin/htk`. When that file is
missing (plain `flutter run`, tests) it falls back, in order, to `HTK_BIN`,
`~/.cargo/bin/htk`, `/opt/homebrew/bin/htk`, `/usr/local/bin/htk`,
`/usr/bin/htk`.

`main()` calls `ensureRunning()` once at startup, in the background. The capture
screen retries its first connect when the supervisor reports a daemon ready, so
a cold start lands on capture instead of the first-run panel. While that attempt
is in flight (`DaemonSupervisor.starting`) the onboarding panel shows
**Starting htk daemon…** and suppresses the first connect's transient gRPC
error, which otherwise flashes for about a second before the retry succeeds.

The appearance choice is mirrored to the native shell (`setAppearance`), which
sets `NSApp.appearance` so the title bar and menus match the Flutter palette;
`system` clears the override and follows macOS.

### Ownership rules

| Situation | Result |
|---|---|
| Something already listens on `host:port` | Adopted, **not** owned. `stopOwned()` does nothing; a user-started daemon keeps running. |
| Nothing listens and a binary is found | Spawned as `htk daemon --grpc host:port`, inherited (not detached) so the app holds the `Process`. Owned. |
| Owned process crashes | Restarted with exponential backoff (`1s, 2s, 4s, 8s, 16s`), at most 5 consecutive restarts; then the supervisor reports `failed`. |
| App quits (Cmd+Q, close, menu Quit) | `stopOwned()`: SIGTERM, wait 4 s, SIGKILL, and no restart. |
| App force-killed / crashes | Nothing can run; the daemon survives. Remove it with `pkill -f 'htk daemon'`. |

Other details:

- The daemon's stdout/stderr are appended to `~/.htk/daemon.managed.log`
  (`/tmp`-safe directory creation included). The log closes on stop.
- Readiness is a TCP connect to `host:port` (same probe as the launcher),
  bounded by 10 s. A process that never listens is stopped and reported as
  failed rather than left running.
- `ensureRunning()` is idempotent and concurrent calls share one attempt. An
  owned-but-unresponsive process is replaced, never duplicated.
- Address defaults: `HTK_DAEMON_HOST` / `HTK_DAEMON_PORT`, else
  `127.0.0.1:8090`.
- `daemonVersion()` runs the resolved binary with `--version` once and caches
  `x.y.z` for Settings. It is null when no binary is available.

The existing manual **Start daemon** / **Retry** path is unchanged; the button
now calls `ensureRunning()` instead of the one-shot launcher.

## Menu bar and login item

Native side: `apps/desktop/macos/Runner/AppDelegate.swift` (bridge + status
item) and `MainFlutterWindow.swift` (window close policy). Channel: `htk/shell`.

### Dart → native

| Method | Arguments | Purpose |
|---|---|---|
| `init` | — | Return current state map; apply persisted menu-bar mode. |
| `updateStatus` | `{recording, paused, systemProxy}` | Menu titles, paused badge, proxy checkmark. |
| `setLaunchAtLogin` | `{enabled}` | `SMAppService.mainApp` register/unregister; returns the actual state. |
| `setMenuBarMode` | `{enabled}` | Hide/show the Dock icon (`NSApp.setActivationPolicy`). |
| `setCloseToTray` | `{enabled}` | Persist close-to-tray. |
| `openWindow` | — | Order the window front and activate. |
| `quit` | — | Terminate after Dart finished cleanup. |

### Native → Dart

- `action` with `pause`, `resume`, `toggleProxy`, `openWindow` or `quit`.
- `state` with the full state map whenever the user flips a checkmark in the
  status menu, so Settings stays in sync.

State keys: `available`, `launchAtLogin`, `launchAtLoginSupported`,
`menuBarMode`, `closeToTray`, `recording`, `paused`, `systemProxy`.

### Menu

Open HTK · Pause/Resume capture · N paused requests · Toggle system proxy ·
Launch at login · Menu bar mode · Close to tray · Quit HTK.

Pause/Resume and the paused count come from the live capture state (the paused
count is also drawn as the status-item title). The proxy item toggles the macOS
system proxy through the existing System page action.

### Semantics

- **Launch at login** uses `SMAppService.mainApp` on macOS 13+. On macOS 12 the
  menu item and Settings toggle are disabled and report
  `launchAtLoginSupported = false`. Registration is unsigned-development-build
  sensitive; a failure is logged and the toggle reflects the system's real
  state instead of lying.
- **Menu bar mode** hides the Dock icon and keeps the status item. Turning it
  off restores `.regular` and activates the app.
- **Close to tray** (or menu-bar mode) makes the red close button hide the
  window (`windowShouldClose` → `orderOut`, return false). With both off,
  closing the window quits as before.
- **Quit from the menu** sends `quit` to Dart; the screen disables a proxy it
  enabled, stops the owned daemon, then invokes `quit` → `NSApp.terminate`. A
  3 s safety timer terminates even if the UI never answers.
- Cmd+Q and the red button go through Flutter's `AppLifecycleListener`
  `onExitRequested`, which performs the same proxy/daemon cleanup.
- Both toggles persist in `UserDefaults` (`htk.menuBarMode`,
  `htk.closeToTray`). Launch-at-login uses the login-item service, not defaults.

## Settings and version

Settings now has an **Application** block:

- Launch at login, Menu bar mode, Close to tray toggles.
- Read-only **App version** and **Daemon version**, plus whether the daemon is
  managed by this app (with pid) or external.

The app version is the constant `htkAppVersion` / `htkAppBuildNumber` in
`apps/desktop/lib/src/app_version.dart` (`0.2.0` / `2`). `test/app_version_test.dart`
fails if it drifts from `pubspec.yaml`; packaging keeps `AppInfo.xcconfig` in
sync. **Packaging must stamp the same `FLUTTER_BUILD_NAME`/`FLUTTER_BUILD_NUMBER`**
(already derived from `pubspec.yaml` by `flutter build`) so Finder's Get Info,
the Settings page and the bundle agree.

## Manual verification

Run from `apps/desktop` with a built app (not `flutter run`, so the window close
policy matches the release bundle):

```sh
flutter build macos --debug
open build/macos/Build/Products/Debug/htk_desktop.app
```

1. **Bundled binary / adoption.** Start a daemon yourself
   (`htk daemon --grpc 127.0.0.1:8090`). Quit and reopen the app: it must
   connect without spawning a second daemon (`pgrep -fl 'htk daemon'`), and
   quitting the app must leave your daemon running.
2. **Owned daemon.** Stop your daemon and reopen the app. The app spawns the
   bundled (or `HTK_BIN`) binary; `~/.htk/daemon.managed.log` gains a
   `supervisor: started pid …` line. Quit from the status menu and confirm the
   owned process is gone (`pgrep -fl 'htk daemon'`) and still run
   `tail -f ~/.htk/daemon.managed.log` while it ran.
3. **Crash restart.** With the app owning the daemon, `kill -9 <pid>` the
   daemon. Within a few seconds the log shows a new pid and the UI reconnects.
   Repeat until five restarts; the app reports failure via the error panel.
4. **Menu actions.** Use the status item: Pause capture (title flips to Resume,
   paused badge appears when a breakpoint is pending), Toggle system proxy
   (`networksetup -getwebproxy Wi-Fi` reflects it), Open HTK (hidden window
   returns), Quit HTK.
5. **Menu bar mode.** Enable it in Settings: the Dock icon disappears, the
   status item remains, the window stays usable. Disable it: the Dock icon
   returns.
6. **Close to tray.** Enable it, press the red close button: the window hides,
   the app keeps running. Open from the menu. Disable it, close again: the app
   quits.
7. **Launch at login.** Enable it in Settings. Confirm it appears under System
   Settings → General → Login Items. Disable and confirm it is removed. On an
   unsigned debug build registration may fail by design; the toggle must snap
   back and not report success.
8. **Version.** Settings → Application shows `0.2.0 (2)`; the daemon version
   matches `htk --version`. Finder Get Info shows the same stamped version.
9. **Window frame.** Resize and move the window, quit and reopen: the frame is
   restored. Unplug an external display (or change resolution) and reopen: the
   window is clamped back on-screen, never smaller than 960×600.
10. **Status glyph.** The menu-bar item uses the HTK hexagon/diamond template
    glyph and tints correctly in light and dark menu bars (no colour baked in).

Caveats:

- `SMAppService` needs macOS 13+; older systems show the option disabled.
- Login-item registration can require a signed app and user approval in System
  Settings; automated tests only cover the Dart wrapper and channel contract.
- The status item requires a real GUI session; widget tests use a fake
  transport (`test/app_shell_test.dart`, `test/live_capture_test.dart`).
- Force-quitting the app (`kill -9`, crash) leaves an owned daemon running;
  that is unavoidable without a helper agent outside the app bundle.
