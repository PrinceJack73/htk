# ADR-0001 — Rust core behind a headless daemon

**Status:** accepted · Phase 0 — UDS transport implemented (peer-credential auth pending) · 2026-11-28

## Context

The product must intercept HTTP/TLS traffic, hold large captures, and run on desktop and mobile. Two shapes were on the table:

1. Core linked directly into the UI process (simplest build, one binary).
2. Core runs headless; the UI attaches over a local transport.

The reference product does neither cleanly: it is an Electron shell plus a *separate* bundled Node server, which is why its installer is 469 MB with two runtimes and a crash in either half takes the window down.

## Decision

`htk-core` is a Rust library. It is hosted by three different processes:

- **desktop:** `htk-daemon` — headless, gRPC over UDS (TCP on Windows), bearer-token auth, CLI + MCP entrypoints.
  UDS is implemented at `~/.htk/htk.sock` (0600); replacing the bearer token with peer credentials on Unix is
  tracked in `docs/phase-1`. The Flutter desktop client currently connects over TCP loopback because
  `grpc-dart` has no Unix-socket transport (`--grpc`), tracked in `docs/phase-2`.
- **Android:** inside the `VpnService` foreground process, called over JNI.
- **iOS:** inside the `NEPacketTunnelProvider` extension, called over a C ABI.

The Flutter UI never owns the proxy. It may link small synchronous helpers via `flutter_rust_bridge`, but the traffic plane is always out-of-process.

## Consequences

- Proxy crash cannot kill the UI; UI crash cannot drop a capture.
- Headless/CLI/CI use and agent (MCP) integration come almost free.
- The UI is replaceable — a future web UI can attach to the same daemon.
- Cost: IPC serialization, pairing/auth, and daemon lifecycle management must be designed in v1, not bolted on.
- Cost: two process trees to debug; mitigated by trace IDs propagated UI↔daemon and a single `just dev` that starts both.

## Rejected alternatives

- **In-process only:** cheaper initially, but makes mobile capture, headless mode and crash isolation impossible without a rewrite.
- **Node sidecar (reference approach):** proven, but drags in a second runtime, bloats install size and caps throughput.
