# Phase 0 — spike log

Recorded measurements and findings. Update after every spike run.

## Environment

| Item | Value |
|---|---|
| Host | macOS 27.0.1, arm64 |
| Rust | stable (clippy 1.100.0), `rustls` + `ring` only |
| Flutter / Dart | 3.50.1 / 3.14.0 |
| Date | 2026-11-28 |

## S1 — Rust MITM interception: **PASS**

Command:

```sh
cd core && ./scripts/spike-s1.sh
```

Result:

| Request | Through proxy | Direct (same run) | Notes |
|---|---|---|---|
| `http://example.com/` | 200 in 229 ms | 200 in 422 ms | absolute-form request |
| `https://example.com/` | 200 in 349 ms | 200 in 577 ms | MITM, generated CA trusted by curl |
| `https://github.com/` | 200 in 551 ms | 200 in 544 ms | 537 KB body relayed |

Capture recorded both exchanges with method, URL, status, headers, byte counts, duration and client address.

### Findings

1. **IPv6 black-hole stalls.** First run took 10 s per request: a resolved IPv6 address was unreachable and each attempt burned the full connect timeout. Fixed with IPv4-first ordering plus a 3 s per-address timeout (`connect_upstream`). Worth keeping for the real engine.
2. **Direct timings are too noisy to measure overhead.** A local origin benchmark is required before claiming the 5% target.
3. **Chunked request bodies are rejected (501).** Streaming uploads and most modern fetch bodies need this in Phase 1.
4. **No keep-alive.** Every exchange opens a new client and upstream connection. Fine for a spike, expensive in reality.
5. **WebSocket `Upgrade` is stripped.** Deliberate: WS needs bidirectional framing, Phase 3.
6. **CA is regenerated per run** and not installed into system trust. Phase 1 adds persistence + per-OS install.
7. **No header redaction yet.** `Authorization`/`Cookie` are captured verbatim — must be redacted at ingest before any UI or export.
8. **64 KiB header cap** is enforced; larger heads fail closed.

## S1b — Mobile cross-compile: **PASS**

| Target | Artifact | Size |
|---|---|---|
| `aarch64-linux-android` | `libhtk_core.so` | 590 KB |
| `aarch64-apple-ios` | `libhtk_core.a` | 26 MB unstripped |

`core/scripts/cross-compile.sh`; NDK 28.2, `rustls`+`ring`, no OpenSSL. Confirms ADR-0005.

## S4 — Flutter capture list: **PARTIAL**

- Design spike renders at 1440×900 from real widgets with real fonts (`apps/desktop/test/goldens/capture_spike.png`), reviewed against `docs/design/ui-direction.md`.
- No Material widgets are used: the app root is `WidgetsApp`, icons are custom-painted, all controls are product primitives.
- **Not yet measured:** 50k-row scroll frame times and RSS. Needs a macOS run with DevTools, not a widget test. Gate remains open.

## S2 — Android interception: **PASS (with caveats)** — see [`s2-android-report.md`](s2-android-report.md)

Chrome HTTPS captured through a proxy-only `VpnService` with the global proxy disabled. Android 14+ CA
trust (Conscrypt APEX) is the open product problem, not interception.

New Phase 1 item: tolerate missing TLS `close_notify` after a complete response (Google endpoints abort
this way; the spike currently 502s them).

## S3 / S5 — not started

Require a physical Android device, an iOS signing team, and the WebView editor harness respectively.

## Baselines to carry into Phase 1

| Metric | Value |
|---|---|
| Debug binary size | 19 MB (`htk`, debug) |
| Proxy overhead | not yet measurable (network noise dominates) |
| Capture throughput | not yet measured (single-request test only) |
