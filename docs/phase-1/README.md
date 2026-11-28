# Phase 1 — core to daemon

Small-team sequence from `PLAN.md`. Status is updated as slices land.

## Done

| Slice | Evidence |
|---|---|
| `htk-proto` compiles (prost + tonic, client and server) | `cargo build -p htk-proto` |
| Proxy publishes into `CaptureBus`; JSONL sink + live subscribers | `core/crates/htk-core/src/capture.rs` |
| gRPC control plane with bearer auth (`~/.htk/daemon-token`, 0600) | `htk daemon`, wrong token → `Unauthenticated` |
| Unix domain socket transport (`~/.htk/htk.sock`, 0600) with TCP fallback | `htk daemon --socket …` / `--grpc …`, verified with `htk tail` |
| Server-side session + filter semantics (hosts, methods, status class, text) | `htk tail --host example.com --method GET`; unit tests in `daemon.rs` |

## Next

| Slice | Notes |
|---|---|
| SQLite metadata store + content-addressed blobs | ADR-0003; bodies never cross the UI bridge |
| `GetBlobRange` | needs the blob store; chunked reads with mmap on desktop |
| Session control | start/stop actually toggles capture; sessions become real rows |
| Replay | `ReplayExchange` with header/body overrides |
| HAR export | `ExportSession` + round-trip fixtures |
| Peer-credential auth on UDS | replaces the bearer token on Unix; token stays for TCP |
| Capture batching | move the JSONL writer off the request path (p99 tail from S1c) |

## Gate reminders

- ≤ 5% p50 overhead at ≥ 20 ms RTT (currently +3.8%).
- Proxy throughput ≥ 8k req/s (currently ~22k on loopback with JSONL capture).
- 1 GB capture opens in < 3 s; 24 h soak without leaks.
