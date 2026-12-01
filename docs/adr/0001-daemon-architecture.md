# ADR-0001 — Rust core behind a headless daemon

**Status:** accepted · Phase 0 — UDS transport implemented (peer-credential auth pending) · desktop TCP-loopback exception accepted 2026-12-01 · 2026-11-28

## Context

The product must intercept HTTP/TLS traffic, hold large captures, and run on desktop and mobile. Two shapes were on the table:

1. Core linked directly into the UI process (simplest build, one binary).
2. Core runs headless; the UI attaches over a local transport.

The reference product does neither cleanly: it is an Electron shell plus a *separate* bundled Node server, which is why its installer is 469 MB with two runtimes and a crash in either half takes the window down.

## Decision

`htk-core` is a Rust library. It is hosted by three different processes:

- **desktop:** `htk-daemon` — headless, gRPC over UDS (TCP on Windows), bearer-token auth, CLI + MCP entrypoints.
  UDS is implemented at `~/.htk/htk.sock` (0600) and remains the default for the CLI, agents and
  headless use; replacing the bearer token with peer credentials on Unix is tracked in
  `docs/phase-1`. The Flutter desktop client connects over TCP loopback with the same bearer token
  (`htk daemon --grpc 127.0.0.1:8090`) — an accepted exception recorded below.
- **Android:** inside the `VpnService` foreground process, called over JNI.
- **iOS:** inside the `NEPacketTunnelProvider` extension, called over a C ABI.

### Desktop transport exception: TCP loopback (accepted 2026-12-01)

`grpc-dart`, the only Dart gRPC runtime available to the Flutter desktop app, has no Unix-domain-socket
transport. Wiring a second transport just for the client would mean shipping a Rust shim/FFI layer
before v1, while the daemon already enforces bearer-token auth and the listener is bound to loopback.

Decision: the Flutter desktop client uses **TCP loopback**, and that is accepted for desktop v1 rather
than treated as a spike workaround. UDS stays the default everywhere else (CLI, headless, MCP) and is
unaffected by this exception.

Revisit when either **grpc-dart gains a UDS transport**, or a **small Rust shim/FFI transport** is added
for another reason (for example peer-credential auth on Unix). Switching transports must not change the
protobuf contract or the bearer-token handshake.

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
