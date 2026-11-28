# ADR-0002 — Protobuf contract as the single interface

**Status:** accepted · Phase 0 — validated with a gRPC slice (TCP loopback + bearer auth)

## Context

Desktop UI, mobile UI, CLI and MCP all need the same data: capture events, bodies, control commands, pairing. GraphQL (reference) is fine for request/response UI but a poor fit for high-frequency streaming of binary-adjacent payloads, and it duplicates schema work per client language.

## Decision

`htk-proto` owns a versioned protobuf schema:

- `CaptureEvent` stream (request start, headers, body chunk ref, response complete)
- `BlobStore` (put/get/stat by content hash, range reads)
- `Control` (capture toggle, filters, rules, breakpoints, replay, session export)
- `Pairing` (device registration, token rotation, revoke)

Encoding: protobuf over gRPC on desktop; the same messages over FFI (mobile) or framed UDS. **Bodies are never inlined** — only `blob_id` + length + hash.

Compatibility: additive-only within v1.x; field numbers never reused; `reserved` on removal; CI runs `buf breaking` against the released schema.

## Consequences

- One schema, generated clients for Dart, Rust, TypeScript (web UI later).
- Efficient framing and forward compatibility.
- Cost: codegen step in CI and a `buf`/`protoc` toolchain for contributors.
- Cost: less ad-hoc explorability than GraphQL; a dev-only inspector tool will be added in Phase 1.
