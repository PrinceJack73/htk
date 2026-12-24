# HTK2

Cross-platform HTTP/TLS debugging proxy: Rust core, Flutter UI, Android + iOS companions.

**Status:** v0.10.30 — desktop v1 feature-complete. The macOS app (Flutter UI + bundled
universal `htk` daemon), live capture/inspection, rules, breakpoints, sessions/HAR,
WebSocket tooling, system proxy/CA integration and the API testing client
(collections, environments/Keychain, Postman/OpenAPI import, in-app and headless
runners) are working. The mobile companions remain a later track.
**Plan:** [`PLAN.md`](PLAN.md) (Plan B: small team, desktop-first) · **Scope:** [`docs/scope/v1-cut-line.md`](docs/scope/v1-cut-line.md) · **Changelog:** [`CHANGELOG.md`](CHANGELOG.md)

## Mobile companion

`apps/mobile` is the HTK Companion (Android/iOS). It pairs with the desktop over
pinned TLS and provides remote session browsing, live capture, and request/
response inspection. On the desktop, open **Devices**, enable **Remote access**
and choose **Pair a phone**. See [apps/mobile/README.md](apps/mobile/README.md).
On-device capture is available on Android 10+ through a proxy-only VpnService that tunnels to the desktop over the paired TLS connection. iOS on-device capture (Network Extension) is a later phase.

## Windows app

The Windows x64 build bundles `htk.exe` beside `htk_desktop.exe`; launching the
app starts the daemon over TCP (`--grpc 127.0.0.1:8090`). Build and package from
the repository root (Flutter + Visual Studio C++ tools, Rust MSVC toolchain and
`protoc` required):

```powershell
powershell -ExecutionPolicy Bypass -File apps\desktop\tool\build_windows.ps1
```

Outputs: `apps\desktop\build\windows\x64\runner\Release\htk_desktop.exe` and
`dist\htk-0.10.20-windows-x64.zip`. Use **System** in the app to enable the
per-user Windows proxy and trust the capture CA (Windows shows its normal
Security Warning for the `CurrentUser\Root` store). Recovery from a terminal:
`.\htk.exe system-proxy off`. Integration notes and known gaps:
[`docs/windows.md`](docs/windows.md); complete case-by-case test guide:
[`docs/windows-manual-testing.md`](docs/windows-manual-testing.md).

## macOS app

The release artifact is a DMG containing `htk_desktop.app` and an `/Applications`
symlink. The app bundle ships the `htk` daemon (universal arm64 + x86_64) and starts
it on launch, so there is nothing else to install.

1. Open `htk-0.10.30-52-macos-universal.dmg` and drag **HTK** (`htk_desktop`) into
   Applications.
2. Launch it from Applications. Builds are ad-hoc signed by default, so on first
   launch macOS may block it: right-click the app → **Open**, or allow it under
   **System Settings → Privacy & Security**. Developer ID/notarized builds do not
   need this step.
3. Use **System** in the app to trust the CA and enable the system proxy. If the
   proxy is ever left on after the daemon stops, run
   `htk system-proxy off` from a terminal.

Build the DMG locally (macOS, Xcode command line tools, Rust + Flutter):

```sh
make package-macos          # dist/htk-0.10.30-52-macos-universal.dmg + .sha256
make package-macos-unsigned # explicit ad-hoc signature
```

Full bundle layout, signing/notarization variables and verification commands:
[`docs/packaging.md`](docs/packaging.md). Icons, the menu-bar template glyph and the
DMG background are generated from the design tokens with
`make brand-assets` (`apps/desktop/tool/generate_brand_assets.swift`).

## React desktop migration

The React + Electron migration UI lives in [`apps/desktop-react`](apps/desktop-react/README.md)
on the `feat/react-desktop-ui` branch. The first vertical slice ports the app
shell, live capture/inspection, API client request/response flow, rules JSON,
paused requests and BeUI command palette/tabs/tooltips/theme toggle against the
same Rust daemon. See [`docs/phase-4/react-desktop.md`](docs/phase-4/react-desktop.md)
for decisions, current coverage and next slices. The Flutter app remains the
shipping release while the migration progresses.

## Layout

```
core/                 Rust workspace
  crates/htk-core     proxy engine, CA, capture, storage (library)
  crates/htk-cli      headless CLI / daemon binary (spike: `htk proxy`)
  crates/htk-proto    protobuf contract (source of truth for every client)
apps/desktop/         Flutter desktop UI (macOS + Windows runners; shipping)
apps/desktop/windows/ Win32 runner, tray bridge (bundles htk.exe)
apps/desktop-react/   React + Electron desktop UI migration (experimental)
docs/                 ADRs, scope, design language, phase plans
```

## Quick start (spike)

```sh
cd core
cargo run -p htk-cli -- proxy --port 8081 --ca-dir ~/.htk/ca --capture capture.jsonl
```

Then point a client at `http://127.0.0.1:8081`:

```sh
curl -x http://127.0.0.1:8081 http://example.com/
curl --proxy http://127.0.0.1:8081 --cacert ~/.htk/ca/ca.pem https://example.com/
```

Captured exchanges are appended to `capture.jsonl` (one JSON object per request).
Sensitive headers (`authorization`, `cookie`, `set-cookie`, API keys) are redacted by default;
set `HTK_CAPTURE_SECRETS=1` to capture them verbatim for local debugging.

The CA key and certificate persist in `~/.htk/ca`, so a trust install survives daemon restarts. Emit a fresh
CA only by deleting that directory.

Or run the whole check end to end (requires network):

```sh
cd core && ./scripts/spike-s1.sh
```

Tests (25-case HTTP conformance suite + unit tests):

```sh
cd core && cargo test
```

## Daemon (Phase 1 slice)

```sh
cd core
cargo run -p htk-cli -- daemon --proxy 127.0.0.1:8081 --grpc 127.0.0.1:8090
```

In another terminal, stream live capture events:

```sh
cargo run -p htk-cli -- tail
```

`htk daemon` runs the proxy plus a gRPC control plane over a Unix domain socket (`~/.htk/htk.sock`, 0600)
with a bearer token at `~/.htk/daemon-token`. `htk tail` filters are applied server-side:

```sh
cargo run -p htk-cli -- tail --host example.com --method GET --status 2
```

Use `--grpc 127.0.0.1:8090` on the daemon (and `--grpc` on `tail`) for TCP, which is required on Windows.

### HTTP/3 clients

`htk daemon` also listens for HTTP/3 on `--h3-listen` (default `127.0.0.1:8443`,
UDP; pass `--h3-listen off` to disable it). This is a **direct QUIC endpoint**,
not a proxy hop: an HTTP system proxy cannot carry HTTP/3, so point an
HTTP/3-capable client at `https://127.0.0.1:8443` explicitly and trust
`~/.htk/ca/ca.pem`. Requests must use absolute-form or carry `:authority`; the
scheme selects upstream TLS. Request bodies stream with a capped capture tee,
upstream h3 is discovered through HTTPS/SVCB DNS first and Alt-Svc second,
bodyless GET/HEAD may use 0-RTT (one 1-RTT retry on rejection), and server push
is captured as child exchanges. Rules, breakpoints/overrides and WebSocket
extended CONNECT (RFC 9220) work over h3; push is never relayed to clients. A
bind failure only disables the h3 listener; the h1/h2 proxy keeps running.

Recording is explicit:

```sh
cargo run -p htk-cli -- start --name demo    # begin a session
cargo run -p htk-cli -- pause                # stop recording, keep the session
cargo run -p htk-cli -- resume               # continue it
cargo run -p htk-cli -- stop                 # close it
cargo run -p htk-cli -- sessions             # per-session request/byte counts
```

Traffic is still proxied while stopped; it is simply not recorded. Captured bodies are stored in `~/.htk/store` (SQLite + content-addressed blobs, ≤ 1 MiB each) and can be
fetched by the id printed by `tail`:

```sh
cargo run -p htk-cli -- get-blob --id <sha256> --out /tmp/body.bin
```

Session control, replay and HAR export are implemented ([`docs/phase-1`](docs/phase-1/README.md)).

## Desktop UI

The Flutter app reads live traffic from the daemon:

```sh
# terminal 1 — grpc-dart has no Unix-socket transport, so expose TCP
cd core && cargo run -p htk-cli -- daemon --grpc 127.0.0.1:8090

# terminal 2 — live UI is the default entrypoint
cd apps/desktop && flutter run -d macos
```

Use the **System** button in the app to enable the macOS system proxy and trust the CA (both need an
administrator prompt). If the proxy is ever left on after the daemon stops, browsing breaks; recover with:

```sh
cd core && cargo run -p htk-cli -- system-proxy off
```

`lib/main.dart` is the live UI entrypoint; the Phase 0 design spike lives in
`lib/design_main.dart` (golden test only). See
[`docs/phase-2`](docs/phase-2/README.md) for the connected surface and remaining gaps.

## Documents

- [`PLAN.md`](PLAN.md) — phased plan, gates, risks, staffing
- [`CHANGELOG.md`](CHANGELOG.md) — release history
- [`LICENSE`](LICENSE) — AGPL-3.0-or-later
- [`docs/phase-0/README.md`](docs/phase-0/README.md) — Phase 0 checklist
- [`docs/phase-1/README.md`](docs/phase-1/README.md) — daemon, sessions, replay, HAR export
- [`docs/phase-2/README.md`](docs/phase-2/README.md) — desktop UI status, gaps and next steps
- [`docs/phase-3/api-testing-client.md`](docs/phase-3/api-testing-client.md) — API testing client (collections, environments, runner)
- [`docs/qa/desktop-0.6-checklist.md`](docs/qa/desktop-0.6-checklist.md) — manual QA script for the 0.6 desktop build
- [`docs/packaging.md`](docs/packaging.md) — macOS bundle, DMG, signing and notarization
- [`docs/scope/v1-cut-line.md`](docs/scope/v1-cut-line.md) — what ships in v1 and what doesn't
- [`docs/design/ui-direction.md`](docs/design/ui-direction.md) — the design language (deliberately not stock Material)
- [`docs/adr/`](docs/adr) — architecture decision records
