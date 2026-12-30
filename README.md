# HTK

HTK is a cross-platform HTTP/TLS debugging proxy: a Rust proxy/daemon core, an
Electron + React desktop app, a Flutter desktop UI, and Android/iOS companion
apps for remote capture.

**Status:** v0.10.30. The current desktop app is in
[`apps/desktop-react`](apps/desktop-react/README.md). The earlier Flutter
desktop UI remains in [`apps/desktop`](apps/desktop/README.md), and the mobile
companions are in [`apps/mobile`](apps/mobile/README.md).

## Features

- Live HTTP/HTTPS capture and inspection through an HTTPS MITM proxy with local
  CA management
- Request/response search, filters, saved views, notes, tags, replay, HAR
  import/export and response diffing
- Website-grouped capture list with expandable domain summaries
- Full replay editor: edit method, URL, request headers and request body before
  replaying
- API testing client: collections, environments, secrets, auth helpers, scripts,
  assertions, runners and GraphQL/gRPC/WebSocket/Socket.IO/MQTT workspaces
- Rules, mocks, breakpoints and response overrides
- HTTP/3 (QUIC), WebSocket, SSE, gRPC and MQTT tooling
- MCP/AI access, team sharing/encrypted bundles, devices/pairing and plugins
- macOS, Windows and Linux packaging paths (see platform notes below)

## Repository layout

```
core/                 Rust workspace
  crates/htk-core     proxy engine, CA, capture, storage (library)
  crates/htk-cli      headless CLI / daemon binary
  crates/htk-proto    protobuf contract (source of truth for every client)
  vendor/h3           temporary patched h3 fork until upstream support lands
apps/desktop-react/   Electron + React desktop app (current desktop client)
apps/desktop/         Flutter desktop UI (macOS + Windows runners)
apps/mobile/          Flutter Android/iOS companion apps
docs/                 ADRs, architecture, security model, packaging and QA notes
```

## Quick start — Rust daemon/CLI

Requires Rust and Cargo.

```sh
cd core
cargo run -p htk-cli -- proxy --port 8081 --ca-dir ~/.htk/ca --capture capture.jsonl
```

Point a client at the proxy:

```sh
curl -x http://127.0.0.1:8081 http://example.com/
curl --proxy http://127.0.0.1:8081 --cacert ~/.htk/ca/ca.pem https://example.com/
```

Then run the daemon and inspect live capture:

```sh
cargo run -p htk-cli -- daemon --proxy 127.0.0.1:8081 --grpc 127.0.0.1:8090
cargo run -p htk-cli -- tail
```

Captured exchanges are appended to `capture.jsonl` (one JSON object per request).
Sensitive headers (`authorization`, `cookie`, `set-cookie`, API keys) are redacted
by default; set `HTK_CAPTURE_SECRETS=1` to capture them verbatim for local
debugging.

Captured bodies are stored in `~/.htk/store` (SQLite + content-addressed blobs).
The CA key/certificate persist in `~/.htk/ca`; delete that directory to emit a
fresh CA. `htk daemon` exposes a gRPC control plane over `~/.htk/htk.sock`
(0600) with a bearer token at `~/.htk/daemon-token`; use `--grpc 127.0.0.1:8090`
for TCP (required on Windows).

## Desktop app (Electron + React)

The current desktop client lives in [`apps/desktop-react`](apps/desktop-react/README.md).
It uses the Rust daemon bundled into the Electron package.

### macOS build and install

Requires Node 22+, Rust, Xcode command-line tools and macOS.

```sh
cargo build --release --manifest-path core/Cargo.toml \
  --target aarch64-apple-darwin -p htk-cli

cd apps/desktop-react
npm ci
npm run package:mac
```

This produces:

- `apps/desktop-react/release/htk-0.10.30-mac-arm64.dmg`
- `apps/desktop-react/release/htk-0.10.30-mac-arm64.zip`
- `apps/desktop-react/release/mac-arm64/HTK.app`

For Intel Macs, build `x86_64-apple-darwin` and run `npm run package:mac:x64`.
Install by opening the DMG and dragging **HTK** into Applications, or copy
`HTK.app` into `/Applications`.

Builds are ad-hoc signed unless a signing identity is configured; macOS may
show the usual unidentified-developer prompt on first launch. See
[`apps/desktop-react/README.md`](apps/desktop-react/README.md) and
[`docs/packaging.md`](docs/packaging.md) for signing, notarization and package
details.

### Development

```sh
cd apps/desktop-react
npm install
npm run dev
```

Tests and checks:

```sh
npm run typecheck
npm test
npm run build
```

The desktop app supports macOS, Windows and Linux packaging via the
`package:mac`, `package:win` and `package:linux` scripts in
`apps/desktop-react/package.json`. The bundled daemon and protobuf contract are
staged automatically by `scripts/stage-release-resources.mjs`.

## Flutter desktop app

The earlier Flutter desktop UI is in [`apps/desktop`](apps/desktop/README.md).
It shares the same Rust daemon and protobuf contract. It is still buildable as
an alternative client:

```sh
# terminal 1 — daemon
cd core && cargo run -p htk-cli -- daemon --grpc 127.0.0.1:8090

# terminal 2 — Flutter desktop UI
cd apps/desktop && flutter run -d macos
```

`make package-macos` builds the Flutter macOS DMG; see
[`docs/packaging.md`](docs/packaging.md).

## Mobile companion

`apps/mobile` is the HTK Companion (Android/iOS). It pairs with the desktop over
pinned TLS and provides remote session browsing, live capture and request/response
inspection. On the desktop, open **Devices**, enable **Remote access** and choose
**Pair a phone**. See [`apps/mobile/README.md`](apps/mobile/README.md). Android
on-device capture is available through a proxy-only `VpnService`; iOS
on-device capture remains a later phase.

## Platform and security notes

- **HTTPS interception:** HTK installs a local CA. Only use it on machines and
  networks you control and remove the CA when you are done.
- **macOS:** ad-hoc builds may need right-click → **Open** on first launch.
- **Windows:** use **System** to enable the per-user proxy and trust the CA.
  Recovery from a terminal: `.\htk.exe system-proxy off`.
- **Linux:** packaging scripts exist; validate the artifact on your target
  distribution before shipping.
- No telemetry or auto-update is configured in this repository.
- Plugins, scripts and AI/MCP access are opt-in; read the
  [security model](docs/security-model.md) before enabling them.

## Documentation

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — development setup and pull request guide
- [`SECURITY.md`](SECURITY.md) — vulnerability reporting and security policy
- [`docs/security-model.md`](docs/security-model.md) — trust boundaries and
  opt-in network features
- [`apps/desktop-react/README.md`](apps/desktop-react/README.md) — Electron app architecture and features
- [`docs/phase-1/README.md`](docs/phase-1/README.md) — daemon, sessions, replay and HAR export
- [`docs/phase-2/README.md`](docs/phase-2/README.md) — Flutter desktop status and surface
- [`docs/phase-3/api-testing-client.md`](docs/phase-3/api-testing-client.md) — API testing client
- [`docs/packaging.md`](docs/packaging.md) — macOS packaging, signing and notarization
- [`docs/windows.md`](docs/windows.md) — Windows integration details
- [`docs/adr/`](docs/adr) — architecture decision records
- [`CHANGELOG.md`](CHANGELOG.md) — release history

## License

HTK is licensed under the **GNU Affero General Public License v3.0 or later**
(AGPL-3.0-or-later). See [`LICENSE`](LICENSE). Third-party components are listed
in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

If you run a modified version of HTK as a network service, the AGPL requires you
to offer the corresponding source code to users of that service.

## Contributing

Contributions are welcome. Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and
follow the provenance and review requirements described there and in
[`docs/adr/0006-clean-room-licensing.md`](docs/adr/0006-clean-room-licensing.md).
