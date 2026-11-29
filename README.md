# HTK2

Cross-platform HTTP/TLS debugging proxy: Rust core, Flutter UI, Android + iOS companions.

**Status:** Phase 0 — discovery & spikes.
**Plan:** [`PLAN.md`](PLAN.md) (Plan B: small team, desktop-first) · **Scope:** [`docs/scope/v1-cut-line.md`](docs/scope/v1-cut-line.md)

## Layout

```
core/                 Rust workspace
  crates/htk-core     proxy engine, CA, capture, storage (library)
  crates/htk-cli      headless CLI / daemon binary (spike: `htk proxy`)
  crates/htk-proto    protobuf contract (source of truth for every client)
apps/desktop/         Flutter desktop UI (macOS first)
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
scheme selects upstream TLS. Bodies are buffered for v1, upstream h3 is used
only when an origin advertises it via `Alt-Svc`, and breakpoints/WebSocket
upgrades are not available over h3 yet. A bind failure only disables the h3
listener; the h1/h2 proxy keeps running.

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

## Live desktop UI (Phase 2 spike)

The Flutter app can read live traffic from the daemon:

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
``` `lib/main.dart` remains the static design spike. See
[`docs/phase-2`](docs/phase-2/README.md).

## Documents

- [`PLAN.md`](PLAN.md) — phased plan, gates, risks, staffing
- [`docs/phase-0/README.md`](docs/phase-0/README.md) — Phase 0 checklist
- [`docs/scope/v1-cut-line.md`](docs/scope/v1-cut-line.md) — what ships in v1 and what doesn't
- [`docs/design/ui-direction.md`](docs/design/ui-direction.md) — the design language (deliberately not stock Material)
- [`docs/adr/`](docs/adr) — architecture decision records
