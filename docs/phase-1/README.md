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
| SQLite metadata store (WAL) + content-addressed zstd blob store | `Store` unit tests; `~/.htk/store/{htk.db,blobs}` |
| Bounded body capture (≤ 1 MiB), de-chunked before storage | 589 B chunked response stored as a 577 B blob, starting `<!doctype` |
| `GetBlobRange` + `htk get-blob` | full body and byte ranges fetched over UDS |
| Session control: start/stop/pause/resume, per-session counts | `htk start/stop/pause/resume/sessions`; paused requests are relayed but not recorded, and resume keeps the same session |
| Session history: `GetSessionExchanges` returns stored exchanges (headers, sizes, body refs) | UI reloads a closed session; smoke test selects the session back |
| Session-scoped event streaming | `StreamEvents` rejects unknown sessions and filters by `exchange.session_id` |
| Persistent CA (key + cert reused across restarts, key 0600) | identical `ca.pem` hash across two daemon runs; HTTPS still verifies after restart |
| HTTP keep-alive: client connection reuse, upstream pool (30 s idle, 8/host), Content-Length/chunked/EOF framing | `tests/keepalive.rs` (1 client + 1 origin connection for 2 requests); HTTPS e2e with 2 requests |
| Protocol metadata | `Exchange`/`StoredExchange` carry the upstream protocol (`h2` or `http/1.1`); HAR export reports `HTTP/2.0` for h2; SQLite migrates existing stores in place |
| Response trailers | h1 chunked trailers and h2 trailers (e.g. `grpc-status`) are read, stored, exposed on `StoredExchange`/`ExchangeCompleted`, forwarded to h1 clients as chunked trailers and to h2 clients as a trailer HEADERS frame. Content-Length responses keep trailers in the capture only | `tests/h2_client.rs` (both origin kinds), `tests/h2_upstream.rs` (h1 client), proxy/store unit tests |
| Request trailers | trailers sent after a chunked h1 or h2 request body are read, captured (`request_trailers`) and forwarded upstream: h1 gets a chunked body + trailer block, h2 gets `send_trailers` | proxy unit tests, `tests/h2_client.rs` (h2 client + h2 origin) |
| Interception rules | `rules.json` (hot-reloaded) matched on host/method/path, now with additive Rust-regex criteria (`host_regex`, `path_regex`; every configured matcher must match, the path includes the query). **Every enabled match applies in file order** (delays sum and clamp at 10 s, the last redirect wins, the first mock short-circuits later rules). Rules can set/remove request and response headers, rewrite the request body (`request_body` UTF-8 or validated base64 `request_body_base64`, applied after the client body is read; framing headers and request trailers are dropped and Content-Length recomputed, and the body actually sent is captured), rewrite the response status/body (`response_body`/`response_body_base64`; 10 MiB buffer cap, oversized bodies relay untouched; a replaced multipart body is retagged `application/octet-stream` unless a rule sets its own `content-type`), pause a request (`pause_request`) and/or the rewritten response (`pause_response`, 120 s default timeout), and mock a WebSocket upgrade (`mock_websocket`: optional `subprotocol`, `frames` of `text`/`binary_base64`, `close_after` default true) without contacting the origin — h1 answers 101 with the RFC 6455 accept, RFC 8441 answers 200, frames are scripted server→client and captured through the frame store. An HTTP `mock` wins when one rule has both. Applied on the h1 and h2 client paths and to RFC 8441 WebSocket handshakes; mock responses are captured with `protocol=mock`. `GetRules`/`SetRules` expose the JSON document; `ListPaused`/`ResolvePaused` drive request and response breakpoints (response CONTINUE may override status/headers/body, ABORT answers 502 and is recorded as `protocol=aborted`); `htk rules show/set` use the rules document from the CLI | `tests/rules.rs` (cumulative headers, mock short-circuit, regex host/path, request-body text/base64/trailer rewrite + capture, response status/body override, base64 + multipart retagging, oversized skip), `tests/h2_upstream.rs` (request-body rewrite to an h2 origin), `tests/websocket.rs` (h1 mock handshake/accept/frames/close, close_after=false stays open, capture), `tests/h2_client.rs` (mock, response override, breakpoints against both origin kinds, RFC 8441 WebSocket rules + mock), `tests/pause.rs` (request and response continue/override/abort/timeout), rule/store/pause unit tests, daemon RPC round-trip |
| Trailer-aware search/filter | the FTS index (v2) covers request and response headers **and** trailers; `htk tail --text` matches headers and trailers too. Older indexes rebuild once on open | store search tests, daemon filter |
| Server push | intentionally disabled upstream (`ENABLE_PUSH=0`) and never offered to clients: browsers removed it, so there is nothing useful to surface | h2 client builder setting |
| HTTP/2 upstream | HTTPS origins negotiate h2 via ALPN; the HTTP/1.1 client request is translated, responses are relayed with Content-Length or chunked framing (plus trailers), and one multiplexed connection per origin is pooled. WebSocket upgrades and replay stay on HTTP/1.1 | `tests/h2_upstream.rs` (local TLS h2 origin through the proxy) + h2c module tests |
| HTTP/2 client side | the MITM acceptor offers `h2`, `http/1.1`; each h2 stream becomes one exchange (request body under flow control, DATA and trailers relayed back with capacity), fetching from an h2 or h1 origin as negotiated. Clients without ALPN keep the HTTP/1.1 path | `tests/h2_client.rs` (CONNECT + TLS + h2 against both origin kinds, including a 256 KiB download) |
| WebSocket over h2 | RFC 8441 extended CONNECT (`:protocol=websocket`): the proxy performs an h1 upgrade to the origin, answers the h2 stream with 200, and relays DATA both ways while capturing frame metadata | `tests/h2_client.rs` extended-CONNECT test (greeting + echoed frame + stored frames) |
| Upstream trust roots | `--upstream-ca <pem>` (repeatable) adds roots for origin TLS, for enterprise CAs or local development origins | `ca::load_certificates` unit test |
| Search (`SearchExchanges` / `htk search`) | FTS5 index over method/URL/host/status/headers, rebuilt on open; whitespace tokens are AND-ed prefix matches; `LIKE` fallback when SQLite lacks FTS5 |
| Retention | `--max-sessions` / `--max-session-exchanges` prune oldest finished sessions and per-session exchanges at startup/session stop, recount session totals, delete orphaned frames and aged unreferenced blobs (bodies and frame payloads) |
| Breakpoint timeout | `htk daemon --pause-timeout-secs <secs>` (default 120) configures how long `pause_request`/`pause_response` hold an exchange before continuing it unchanged; the value is threaded into the daemon's shared `PauseStore` | `pause` unit test for the configured timeout, CLI parse tests for the flag and default |
| WebSocket pass-through: `Upgrade` preserved, `101` relayed, bidirectional tunnel, handshake captured | `tests/websocket.rs` (local echo origin) |
| WebSocket frame metadata: direction, opcode, length, 256 B preview, shared sequence; flushed ~2/s and on close | `tests/websocket.rs` asserts both directions are stored; parser unit tests |
| WebSocket frame payloads: up to 1 MiB per frame and a 32 MiB per-exchange budget shared across directions (both configurable via `--max-frame-payload-bytes` / `--max-exchange-payload-bytes`, `0` disables payload capture; ceilings 64 MiB / 4 GiB), stored as content-addressed blobs (zstd dedupe) with `payload_blob_id`/`payload_truncated`/`payload_size`; over-cap or over-budget frames keep metadata + preview and are flagged truncated; `ws_frames()` reads metadata only | `tests/websocket.rs` (payload bytes both directions, custom 2 B budget truncates both ways), `tests/h2_client.rs` extended CONNECT, parser + store unit tests (truncation, budget, zero budget, migration, GC), CLI flag parse tests |
| WebSocket frame capture off the proxy task: each ~500 ms / 200-frame flush enqueues a batch (metadata + payload bytes, moved) onto a bounded frame writer; payload compression, blob writes and frame rows happen on the blocking pool, in order per exchange. A full queue drops the batch, counts it (`dropped_frames()`) and logs at most once per second; connection close and SIGINT/SIGTERM shutdown drain pending batches (best effort, 500 ms) | `capture.rs` unit tests (async write + flush drains, full-queue drops without blocking, bus drop drains, budget validation); `tests/websocket.rs` |
| Store scale evidence: 50k exchanges, newest-500 session page (new `(session_id, started_at)` index; daemon no longer materialises the whole session), FTS search, 10k frame metadata rows; loopback benchmark rerun | `tests/scale.rs --ignored`, numbers in `docs/phase-1/performance.md` |
| Content-Encoding decoding before storage (gzip, deflate, br, zstd, stacked, 4 MiB cap) | gzip 412 B wire body stored as 577 B `<!doctype html>`; unit tests round-trip and fall back on corrupt/unknown |
| Bounded, batched capture writer; JSONL + SQLite off the request path | `capture.rs` / `store.rs` tests; `docs/phase-1/batching.md` |
| Replay (`ReplayExchange` / `htk replay`) | direct-to-origin HTTP/1.1; header overrides (replace/append) and removals, body override; replays are recorded as new exchanges with the headers actually sent |
| HAR 1.2 export (`ExportSession` / `htk export`) | text inlined, binary base64; 3 unit tests + daemon e2e |
| Session rename + delete (`RenameSession` / `DeleteSession`, `htk sessions rename/delete`) | rename trims the name, rejects blank input and also updates the active session's live copy; delete rejects the active/recording session with `FAILED_PRECONDITION`, then removes its exchanges, WebSocket frames and every blob no remaining exchange or frame references (shared content-addressed bodies and frame payloads survive). Blob GC is shared with `prune`, which keeps its 1-day grace; explicit deletes collect orphans immediately | store tests (cascade, shared blob survival, orphan removal), daemon RPC tests (active delete rejected, rename trims/syncs), desktop widget tests |

## Next

| Slice | Notes |
|---|---|
| Peer-credential auth on UDS | replaces the bearer token on Unix; token stays for TCP |
| Replay follow-ups | HTTPS verified manually against a public origin (h2-capable, forced to HTTP/1.1); redirect policy still open |
| HAR follow-ups | `Content-Encoding` (gzip/br) decoding; `serverIPAddress`/`connection` from connect events |
| Blob writes | `put_body` is still synchronous on the request path |

## Gate reminders

- ≤ 5% p50 overhead at ≥ 20 ms RTT (currently +3.9%, `HTK_LOG=warn`; +5.3% with default INFO logging).
- Proxy throughput ≥ 8k req/s (currently ~22k on loopback with JSONL capture).
- 1 GB capture opens in < 3 s; 24 h soak without leaks.
- Store scale sample: 50k exchanges insert in 2.7 s, newest-500 session page in 2.8 ms (debug build; see `docs/phase-1/performance.md`).
