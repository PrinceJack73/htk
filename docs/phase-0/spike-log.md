# Phase 0 — spike log

Recorded measurements and findings. Update after every spike run.

## Environment

| Item | Value |
|---|---|
| Host | macOS 27.0.1, arm64 |
| Rust | stable (clippy 1.100.0), `rustls` + `ring` only |
| Flutter / Dart | 3.50.1 / 3.14.0 |
| Date | 2026-11-28 |

## S1w — HTTP/3 upstream via Alt-Svc: **PASS**

- **Transport.** `h3_upstream::H3Pool` owns one QUIC endpoint per address family and one pooled h3
  connection per alternate authority (host + UDP port). TLS is 1.3 with ALPN `h3`; SNI uses the origin
  host, roots are the existing webpki set plus `--upstream-ca`, and 0-RTT is disabled. The h3 client
  config is derived from `ProxyConfig::upstream_tls` by cloning it and switching ALPN to `h3`, so an
  injected test CA (or an enterprise CA) is trusted without a second configuration knob.
- **Selection is Alt-Svc-only.** The first request to an origin goes over h1/h2. Responses are scanned
  for `alt-svc` (`h3=":PORT"` or `h3="HOST:PORT"`), and the entry is cached per origin `(host, port)`
  until `ma=` expires (24 h default). `ma=0` is not cacheable. `clear` and non-h3 protocols are ignored.
  Later requests use the cached h3 target only while the entry is fresh; the request authority keeps the
  original origin port, not the alternate UDP port.
- **Failure handling.** A connection/send failure before the request HEADERS go out evicts the h3
  connection and the Alt-Svc entry, then retries the request once over h1/h2. Anything after HEADERS is
  returned as an error, so a POST is never replayed. A pooled h3 connection with a QUIC close reason, a
  GOAWAY or a stream-open failure is evicted and re-opened on the next request.
- **Relay.** v1 buffered the request body for h3; S1ae replaced that with streaming (the buffered entry
  point remains for rule/mock cases). The response body streams back and h3 trailers become h1 chunked
  trailers (Content-Length responses keep them in the capture, as on h2). Exchanges are captured with
  `protocol="h3"` and the real byte counters/body blobs. Header edits, redirects and delays apply before
  the h3 attempt.
- **Rule boundary (v1).** Requests matched by a rule that needed buffering (request-body rewrite,
  `mock`, `mock_websocket`, `pause_request`, `pause_response`) or a response override
  (`response_status`/`response_body`) stayed on h1/h2. S1ae narrows this to HTTP/WS mocks and upgrades.
- Verified: `tests/h3_upstream.rs`: a local h2 origin advertising Alt-Svc followed by a local
  QUIC/h3 origin (certificate from `Ca`, trusted through the injected upstream TLS config) covering
  discovery, connection reuse, POST body with response trailers, a 1 MiB response + capture, `ma=0`
  expiry, fallback on a dead QUIC port and the rule boundary; five `h3_upstream` unit tests cover
  parsing/caching, `clear`, `ma=0` and clock expiry. `cargo test --workspace` **157 passed, 1 ignored**
  (scale); the ignored scale run was executed once: 50k exchanges 3.3 s, page 3.6 ms, FTS 248 ms, 10k
  frame rows 39 ms. `cargo clippy --workspace --all-targets -- -D warnings` and `cargo fmt --check`
  clean.
- Caveats: upstream only — there is no client-facing QUIC listener yet (client side remains h1/h2);
  discovery requires Alt-Svc (no DNS/SVCB or manual h3 endpoint); request bodies were buffered with no
  cap before the h3 send (superseded by S1ae); Alt-Svc authorities were `host:port` only (IPv6 literals
  skipped; superseded by S1ae); `clear` is ignored; 0-RTT and h3 server push are disabled.

## S1ae — HTTP/3 parity: streaming, breakpoints, discovery, WebSockets: **PASS (with a documented WS limit)**

- **Request streaming.** Both h3 paths stream request DATA to the upstream after HEADERS. The h3 client
  listener peeks one DATA frame: bodyless requests keep the buffered path, any body opens an h1, h2 or
  h3 upstream stream and relays DATA as it arrives. `h3_upstream::StreamingRequest` sends QUIC DATA and
  request trailers, then reads the response; the buffered `send_request` stays for rules that need the
  whole body. The h1/h2 client paths now stream to a fresh Alt-Svc h3 target too (`open_streaming` tries
  h3, then h2, then h1). A `BodyTee` keeps at most `max_body_bytes` for capture while the stream itself
  is uncapped; `request_body_bytes` always reports the real length. Request trailers reach h2/h3
  upstreams at `finish`, and an h1 upstream when the client used chunked framing.
- **Breakpoints and overrides.** `pause_request` and `pause_response` work on the h3 client listener and
  for h3 upstream responses, at the same points as h1/h2. Request body rewriting, request/response
  breakpoints and response status/body overrides buffer the same way (10 MiB override cap, `max_body_bytes`
  preview for requests). CONTINUE may replace headers/body (and status for responses); ABORT answers 403
  for a request and 502 for a response and is captured as `protocol="aborted"`. The rule boundary is now
  only HTTP/WS mocks (`mock`, `mock_websocket`) and WebSocket upgrades; everything else may use h3.
- **Discovery polish.** Alt-Svc authorities may be bracketed IPv6 literals (`h3="[::1]:443"`); the host
  is stored unbracketed, bracketed again for URIs and used unbracketed for SNI. `ma=0` still evicts,
  `clear` stays ignored. DNS/SVCB discovery remains out of scope.
- **WebSockets over h3 (superseded by S1af).** At the time, `h3` 0.0.8 could not represent
  `:protocol=websocket`: its `Protocol` type parsed only `webtransport`/`connect-udp`, so an RFC 9220
  extended CONNECT was rejected at the header layer (stream reset) before the listener saw it, and the
  client could not construct one either. The listener answered every `CONNECT` and every
  `Upgrade: websocket` request with a clear 501; no protocol hack was added. h1/h2 WebSockets were
  unchanged. S1af now implements this through a one-change vendored `h3` fork.
- Verified: `tests/h3_client.rs` (3 MiB POST to h1/h2/h3 with a 64 KiB cap, trailers to h1/h3, request
  pause continue/abort, response pause override/abort, CONNECT/extended CONNECT/upgrade 501s),
  `tests/h3_upstream.rs` (h1 client streaming 3 MiB to h3, h3 response breakpoint + override, updated
  rule boundary), `h3_upstream` IPv6 parse/cache/expiry unit tests. `cargo fmt --check`,
  `cargo clippy --workspace --all-targets -- -D warnings` and `cargo test --workspace` are clean; the
  ignored scale run was executed once.

## S1ag — HTTP/3 discovery (SVCB/HTTPS), 0-RTT, push capture: **PASS**

- **SVCB/HTTPS discovery.** `h3_discovery` queries `HTTPS <origin>` and falls back to `SVCB`
  when the `HTTPS` answer is empty/errors. Records are decoded through `hickory-resolver` 0.26.3
  (async, system resolver; injectable behind `HttpsResolver`). Selection follows RFC 9460:
  alias mode is chased (max 3), only `alpn` sets containing `h3` are usable, the lowest usable
  priority wins, and `port`, `ipv4hint`, `ipv6hint` and `no-default-alpn` are honoured. Positive
  answers cache for the record TTL, empty/error answers for 60 s, and a failed target is suppressed
  for 30 s. IP-literal origins skip DNS. Selection order is SVCB → fresh Alt-Svc → h1/h2; the
  switch is `--h3-svcb on|off` (default on) and `h3_svcb` in settings.
- **0-RTT.** The h3 client enables TLS 1.3 early data on the shared rustls resumption store and
  uses `Connecting::into_0rtt()` only for bodyless GET/HEAD. It waits for the handshake result:
  acceptance keeps the early-data request, rejection discards it and retries exactly once at
  1-RTT. POST/PUT/DELETE, CONNECT/WebSockets and bodies never opt in. Switch: `--h3-0rtt on|off`
  (default on) and `h3_0rtt`. The direct client listener still has no downstream 0-RTT.
- **Server push (S1ah).** The vendored `h3` fork implements the client half of RFC 9114 push.
  `Builder::enable_push(16)` sends `MAX_PUSH_ID(16)` directly after `SETTINGS`; PUSH_PROMISE is
  decoded, validated (over-limit/duplicate IDs are `H3_ID_ERROR`/`H3_GENERAL_PROTOCOL_ERROR`) and
  tied to the parent request stream. Accepted push streams are buffered (bounded at 16, then
  `H3_REQUEST_CANCELLED`) until their promise is known and surfaced as `PushedResponse` through
  `Connection::push_receiver()` (`recv_response`/`recv_data`/`recv_trailers`). The proxy records
  each one as a child exchange: `parent_exchange_id`, promised method/URL/request headers,
  response status/headers/trailers and a `max_body_bytes`-bounded body, `protocol=h3`,
  `client=h3-push`. `--h3-push on|off` (default on) / `h3_push` controls it; off sends no
  `MAX_PUSH_ID` and ignores promises safely. Pushes are captured only, never relayed to the
  proxy's client. `parent_exchange_id` is a migrated SQLite column, counted in session totals and
  pruned with the parent.
- Verified: `tests/h3_upstream.rs` (SVCB first request + IP hint target, SVCB preference, miss →
  Alt-Svc, failed-SVCB suppression, TTL re-query, switch off, 0-RTT ticket reuse, POST opt-out,
  two pushed responses as children with parent/session/body/trailers, push-off with no
  `MAX_PUSH_ID` and no children, over-limit promise safety with the pooled connection still
  usable), store migration/prune tests, `h3_discovery` unit tests (priorities,
  alpn/no-default-alpn, port/hints, alias, malformed/empty, negative and positive TTL,
  IP literals). `cargo fmt --check`, clippy `-D warnings`, the workspace tests and the ignored
  scale test are green.

## S1af — HTTP/3 WebSockets (RFC 9220, vendored `h3` patch): **PASS**

- **Vendored patch.** `h3` 0.0.8 is the latest release and its `Protocol` enum has no `websocket`
  value, so `core/vendor/h3` is a byte-for-byte copy of the crate with one change in `src/ext.rs`:
  `Protocol::WEBSOCKET`, `as_str() == "websocket"` and `from_str("websocket")`. Everything else the
  RFC needs already exists upstream: `enable_extended_connect(true)` emits
  `SETTINGS_ENABLE_CONNECT_PROTOCOL`, `Pseudo::request` copies a `Protocol` extension into
  `:protocol` for `CONNECT`, and the server parses `:protocol` back into the request extensions. The
  fork is wired through `[patch.crates-io] h3 = { path = "vendor/h3" }` in `core/Cargo.toml` and
  excluded from workspace membership; `h3-quinn` 0.0.10 is untouched. `vendor/h3/PATCHES.md`
  documents the exact diff and the removal condition. Remove the fork when upstream releases an
  equivalent `Protocol::WEBSOCKET`.
- **Client listener.** The h3 server builder enables extended CONNECT. `CONNECT` with
  `:protocol=websocket` is handled as a WebSocket: rules match as a `GET` upgrade (delay, request
  header edits, redirect, `mock`, `mock_websocket`), the downstream stream is answered `200` (plus the
  negotiated `sec-websocket-protocol`, never `Sec-WebSocket-Accept`), and DATA is relayed in both
  directions through the normal `FrameObserver`, so frames/blobs/capture behave exactly like h1/h2.
  The capture is a `101` exchange whose `protocol` is `http/1.1` or `h3` depending on the origin,
  or `mock`. Close is a WebSocket close frame followed by a stream FIN, and the tunnel waits for both
  halves so the close frame is captured before the exchange ends.
- **Upstream h3.** A fresh Alt-Svc entry opens `CONNECT` + `:protocol=websocket` with
  `H3Pool::open_websocket`; the request send side is intentionally never finished (it is the client
  half of the tunnel), `sec-websocket-key`/`sec-websocket-accept` are stripped per RFC 8441, and
  `origin`, `sec-websocket-version`, `sec-websocket-protocol` and `sec-websocket-extensions` carry
  over. `200` is the accepted upgrade; other statuses are relayed as an ordinary h3 response. A QUIC
  failure before HEADERS evicts the Alt-Svc entry and falls back once to the h1 upgrade; errors after
  HEADERS are never replayed. If no Alt-Svc entry exists, upstream WebSockets stay on the existing
  h1 upgrade (no h2 RFC 8441 origin path).
- **Rejections.** A plain `CONNECT`, an extended CONNECT with any other `:protocol`
  (`webtransport`, `connect-udp`), and an ordinary h3 request carrying `Upgrade: websocket` all
  answer `501` with a message naming the supported mechanism.
- Verified: `tests/h3_client.rs` (extended CONNECT to a local h1 origin echoing frames with greeting,
  client frame, close frame and capture/blobs; `mock_websocket` over h3 with subprotocol, text/binary
  frames and close; Alt-Svc warm-up followed by an upstream h3 extended CONNECT to a local QUIC echo
  origin; plain CONNECT/webtransport/upgrade-token 501s; all pre-existing h3 client tests). h1/h2
  WebSocket suites are unchanged and green. `cargo fmt --check`,
  `cargo clippy --workspace --all-targets -- -D warnings` and `cargo test --workspace` are clean
  (215 passed, 1 ignored); the ignored scale run was executed once: 50k exchanges 3.1 s, page 7.4 ms,
  FTS 213 ms, 10k frame rows 67 ms.
- Caveats: `Sec-WebSocket-Extensions` is forwarded but the proxy does not negotiate extensions; there
  is no WebSocket-over-h2 origin path (upstream stays h1 or h3); upstream h3 still requires Alt-Svc;
  the vendored `h3` fork must be removed once upstream exposes the protocol value.

## S1v — Async HTTP body blobs and h1 request trailers: **PASS**

- **Bodies off the proxy task.** `CaptureBus::put_body` now only hashes the body (SHA-256), does a
  best-effort store dedupe (`Store::try_blob_ref`, skips when the store lock is busy), suppresses
  duplicates already in flight, copies the bytes into a bounded queue and returns the final `BlobRef`.
  A dedicated body writer (64 bodies / 256 MiB, coalescing 16 per commit) zstd-compresses, writes the
  blob file and inserts the `blobs` row on `spawn_blocking`. `flush`, `flush_blocking` and shutdown
  drain it; a full queue drops the capture, counts it in `dropped_bodies()` and warns at most once per
  second, while the exchange keeps its real `request_body_bytes`/`response_body_bytes` and simply has
  no body ref.
- **Compression policy.** The ref must name the representation before the write, so the policy depends
  only on size: raw below 256 B, zstd at or above. The writer stores exactly what the ref advertises;
  the trade-off is that incompressible bodies above 256 B do not fall back to raw. Existing rows win:
  a body stored earlier by replay/HAR still reports the compression on disk.
- **Reader wait.** `CaptureBus::get_blob_range` retries once after waiting up to 3 s for an in-flight
  body, because exchange rows can be committed before their blob. Direct `Store` users are unchanged.
  The writer marks bodies finished from its blocking commit thread, so the wait does not depend on the
  caller's runtime being free.
- **h1 trailer fix.** An h2 client that declares `Content-Length` and then sends trailers used to lose
  them on an h1 upstream. The streaming path now re-frames the h1 request as `Transfer-Encoding:
  chunked` (dropping `Content-Length`) whenever trailers may follow; when the whole body arrived in the
  peeked DATA frame with END_STREAM (no trailers) `Content-Length` is kept. h2 upstreams keep the
  declared length and use `send_trailers` either way.
- **Measured (release, shared laptop).** Caller-side body write for 1 KiB bodies: p50 **91.5 µs →
  9.6 µs**, p95 **252 µs → 52 µs**, p99 **846 µs → 81 µs** (temporary A/B harness; `Store::put_blob`
  vs `CaptureBus::put_body`, 1,000 bodies). Loopback bench (JSONL capture, 1 KiB responses, no bodies
  captured): 0 ms c32 4k → proxied p50 1.44–1.47 ms, ~21–22k req/s; 20 ms c16 2k → p50 overhead
  **+4.8% (INFO)** and **+3.4/+3.5/+5.1% across three warn runs**, ~640 req/s. Scale test unchanged:
  50k exchanges 2.9–3.1 s, page 2.7–2.8 ms, FTS 147 ms, 10k frame rows 20.5–20.7 ms.
- Verified: new capture tests (return-before-write, both compression policies, dedupe with a one-slot
  queue, count/byte shedding, in-flight reader wait, `Drop` drain) and proxy integration tests (a
  512 KiB upload fetched through the live event before a flush; h2 `Content-Length`+trailers to an h1
  origin, with and without trailers). `cargo test --workspace` 146 passed, 1 ignored (scale);
  `cargo clippy --workspace --all-targets -- -D warnings` and `cargo fmt --check` clean.
- Caveats: the proxy task still hashes and copies each body under `max_body_bytes`; a full body queue
  loses captures (visible via `dropped_bodies()`); `get_blob_range` blocks its thread for up to 3 s and
  should be called from `spawn_blocking` on a current-thread runtime; h2→h1 uploads larger than one
  DATA frame use chunked framing even without trailers (h2 gives no advance trailer signal).

## S1t — Request-body streaming end to end: **PASS**

- **Decision before the body is read.** Both client paths collect `matching_rules(method, host, path)` first
  and buffer only when a match carries `request_body`/`request_body_base64`, `mock`, `mock_websocket` or
  `pause_request`, or the request is an upgrade. Everything else relays the body as it arrives; bodyless
  requests keep the old buffered path unchanged (including upstream retry semantics).
- **HTTP/1.1 client.** `Content-Length` bodies move upstream in 16 KiB reads; chunked bodies are decoded
  (sizes/extensions stripped, chunk data streamed) and re-encoded with `Transfer-Encoding: chunked`, so
  request trailers still reach the origin. The h1 upstream uses `Content-Length` when known and chunked
  otherwise.
- **HTTP/2 client.** The first DATA frame is peeked (a bodyless request falls back to the buffered path),
  then DATA streams to the origin with capacity waits; h2 upstream accepts it as DATA and request trailers
  via `send_trailers`, h1 upstream gets chunked framing (or `Content-Length` when the client declared one and
  no trailers can follow; see S1v).
- **Capture.** A bounded tee keeps at most `max_body_bytes` of the decoded payload. Over the cap the bytes
  stop being retained but the upload continues; `request_body_bytes` still reports the full length and no
  body blob is stored. Under the cap the body is stored through `put_body` after the upload (asynchronously
  since S1v).
- Verified: 8 MiB h1→h1 `Content-Length` upload with a 1 KiB cap (origin got 8 MiB, capture had no body,
  `request_body_bytes` = 8 MiB); 2 MiB chunked upload with trailers forwarded; 4 MiB h1→h2; 3 MiB h2→h1 and
  h2→h2. Body-rewrite and request-breakpoint tests still buffer and behave exactly as before.
  `cargo clippy --workspace --all-targets -- -D warnings` clean; `cargo test --workspace` 125 passed.
- Caveats: at the time an h2 client that declared `Content-Length` *and* sent trailers lost the trailers
  on an h1 upstream (fixed in S1v: chunked re-framing); request bodies were stored one exchange at a time
  after upload rather than before it started.

## S1s3 — Breakpoint badge, auto-open and configurable timeout: **PASS**

- Daemon: `htk daemon --pause-timeout-secs <u64>` (default 120) is threaded into
  `PauseStore::new(Duration::from_secs(..))`; the startup banner prints the effective value.
  `PauseStore::default()` still uses the core `PAUSE_TIMEOUT` (120 s), so test constructors are unchanged.
- Live screen: while connected it polls `ListPaused` every 2 s. The rail pause button carries a
  warn-coloured count badge. A growing count auto-opens `PausedOverlay` when no other overlay is open;
  closing the panel leaves it closed while the count is unchanged, and a further increase reopens it.
  Polling stops on disconnect and is cancelled in `dispose`.
- Resolves still refresh the panel and now report the fresh list back to the screen, so the badge updates
  immediately instead of waiting for the next tick.
- Coverage: configured-timeout and default pause unit tests; CLI parse tests for the flag and default;
  widget tests for the badge count, 0→1 auto-open, closed-with-unchanged count, re-open on 1→2, no
  auto-open over the rules overlay, manual rail open, and timer cancellation on dispose.
  `flutter analyze` clean; `flutter test` 137 passed, 1 skipped; `cargo clippy` clean;
  `cargo test --workspace` 106 passed.

## S1u — Interception rules v3 (regex, request bodies, WebSocket mocks): **PASS**

- **Regex matchers.** Rules gained optional `host_regex` and `path_regex` (Rust `regex` crate) alongside the
  exact/wildcard `host`, `method` and `path_contains` fields. Matching stays conjunctive: every configured
  criterion must match. Regexes see the host without a scheme/port and the origin-form path **including the
  query**. Both patterns are compiled during save/load; `SetRules` rejects invalid patterns and a manually
  edited reload warns and skips only the invalid rule (the rest load; a file that fails to parse keeps the
  previous rules).
- **Request-body rewriting.** `request_body` (UTF-8) and `request_body_base64` (standard base64, wins within
  a rule) replace the body after it is read from the client and before capture/upstream. The replacement
  drops `Content-Length`/`Transfer-Encoding`/`Content-Encoding`/`Trailer`, clears request trailers, and
  re-frames with a fresh Content-Length (none for an empty body). Works for h1 and h2 clients against h1 and
  h2 origins; the captured `request_body` is the bytes actually sent.
- **WebSocket mocks.** `mock_websocket` answers a matching upgrade without contacting the origin:
  `subprotocol` is echoed, `frames` (`{"text": …}` or `{"binary_base64": …}`) are sent server→client as
  unmasked text/binary frames immediately after the handshake, and `close_after` (default `true`) follows
  them with a normal 1000 close and a half-close; `false` keeps reading/discarding client frames until the
  peer closes. h1 replies `101` with `Sec-WebSocket-Accept = base64(SHA-1(client key + GUID))`; RFC 8441
  answers the CONNECT stream with `200` plus the same subprotocol header. Delay, request header/redirect
  rules still apply first; an HTTP `mock` on the same rule wins over `mock_websocket`, and the first mock in
  file order still short-circuits later rules. The exchange is captured with status `101`,
  `upgrade: websocket`, `protocol=mock`, and mock frames go through the normal frame parser/blob store.
- Coverage: `rules.rs` unit tests (regex matching/validation, body precedence and re-framing, mock JSON
  defaults/validation/ordering), `tests/rules.rs` (regex matching through the proxy; text, base64 and
  trailer-clearing request rewrites to an h1 origin with captured bodies), `tests/h2_upstream.rs` (request
  body rewrite to an h2 origin), `tests/websocket.rs` (h1 handshake/accept/subprotocol/frames/close,
  `close_after=false`, captured exchange + frames), `tests/h2_client.rs` (RFC 8441 mock). `cargo fmt --check`,
  `cargo clippy --workspace --all-targets -- -D warnings` and `cargo test --workspace` are green.

JSON (additive; omitted fields keep their previous meaning):

```json
{
  "rules": [{
    "host_regex": "^api[0-9]+\\.example\\.com$",
    "path_regex": "^/v[0-9]+/items(\\?.*)?$",
    "method": "POST",
    "request_body": "{\"replaced\":true}",
    "mock_websocket": {
      "subprotocol": "chat",
      "frames": [{"text": "hello"}, {"binary_base64": "AAEC"}],
      "close_after": true
    }
  }]
}
```

## S1s2 — WebSocket Frames list (filters + selection): **PASS**

- The inspector's Frames tab is now a purpose-built `FrameList` widget (design primitives only) instead of
  an inline `ListView` in `live_capture_screen.dart`.
- Header shows `N frames`, a `visible of total` count while filtering, and Refresh. Filter rows cover
  direction (All / Client→Server / Server→Client) and kind (All / Text / Binary / Control, where control
  includes continuation and ping/pong/close), plus a case-insensitive text search. Search matches the
  frame **preview** only — the daemon caps previews at 256 B, so stored payloads are never scanned.
- The list stays virtualised (`ListView.builder`, fixed 28 px rows) with sequence, direction arrow, opcode,
  payload size and preview columns. Tapping a row selects it (stripe + raised background); the selected
  sequence survives a Refresh that replaces the frames and is cleared when another exchange is selected.
- Empty states distinguish "No frames captured yet" from "No frames match the filters" (with Clear).
- A 190 px `FrameDetailPane`-shaped slot sits below the list with the placeholder copy "Select a frame to
  inspect the payload". The pane itself is not implemented here; the intended call site and API are
  documented in `frame_list.dart`.
- Coverage: four new widget tests in `test/live_capture_test.dart` (list columns/rendering, direction/kind
  and preview filters, no-matches + Clear, selection across Refresh and reset on exchange change).
  `flutter analyze` clean; `flutter test` 70 passed, 1 pre-existing skip.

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

## S4 — Flutter capture list: **PASS** — see [`s4-perf-report.md`](s4-perf-report.md)

Measured in profile/AOT on a Mac16,10 (M4), 1440×900, reproducing twice via `tool/perf_s4.sh`:

| Metric | Result |
|---|---|
| FPS | 59.98 (601 frames / 10.02 s) |
| p50 / p95 / worst | 5.81 / 8.78 / 10.89 ms |
| Frames over 16.7 ms | 0 / 601 |
| RSS growth after warm-up | +5.1 MiB (peak 194.3 MiB absolute) |
| Rows virtualised | 50 built at the middle of 50,000 |

Debug/JIT is borderline (p95 ≈ 15.8 ms) and is reported as a caveat, not the gate. Not yet covered: live inserts,
sort/filter rebuilds, inspector interaction, 5K/120 Hz displays.

## S2 — Android interception: **PASS (with caveats)** — see [`s2-android-report.md`](s2-android-report.md)

Chrome HTTPS captured through a proxy-only `VpnService` with the global proxy disabled. Android 14+ CA
trust (Conscrypt APEX) is the open product problem, not interception.

New Phase 1 item: tolerate missing TLS `close_notify` after a complete response (Google endpoints abort
this way; the spike currently 502s them).

## S3 / S5 — not started

Require a physical Android device, an iOS signing team, and the WebView editor harness respectively.

## S1d — Spike hardening: **PASS**

Three defects found during S2 are fixed and tested:

| Fix | Verification |
|---|---|
| Chunked request bodies decoded and re-sent with `Content-Length` | `curl -H "Transfer-Encoding: chunked" --data-binary "hello chunked world"` → 200, capture shows 19 request bytes |
| Missing TLS `close_notify` tolerated after a complete response | `accounts.google.com/ListAccounts` → its own 400, zero `upstream failed` log lines |
| Sensitive headers redacted at capture time | `Authorization: Bearer supersecret123` recorded as `<redacted: 21 bytes>`; `HTK_CAPTURE_SECRETS=1` disables |

Unit tests cover chunk extensions, trailers, split reads and malformed sizes (`cargo test -p htk-core`, 5 tests).
Known limit: `Expect: 100-continue` is still unhandled, and chunked trailers are consumed rather than forwarded.

## S1ac — First-run connection panel + daemon auto-start: **PASS**

- The offline list pane is now a guided panel: start the daemon, trust the CA, enable the system proxy.
  Binary discovery probes `HTK_BIN`, `~/.cargo/bin/htk`, `/opt/homebrew/bin/htk`, `/usr/local/bin/htk`
  and `/usr/bin/htk` (a GUI app inherits a minimal PATH), launches `htk daemon --grpc <host:port>`
  detached, and polls the port for up to 8 s. An already-listening daemon is reused.
- Once connected, the panel keeps showing until the CA is trusted and the proxy routes through HTK, then
  disappears (or can be dismissed); System settings stays one click away. The paused/search empty states
  take precedence so they are never hidden.
- Verified with widget tests: offline start-daemon callback and error, connected trust -> proxy flow, and
  the panel yielding to the capture list; launcher candidate/override unit tests.

## S1ab — Interception rules v1: **PASS**

- `rules.json` is the source of truth: flat rules matched on host (`exact`, `*.suffix`, `*`), method and path
  substring. The first enabled match applies; the file is polled (~500 ms) so manual edits take effect.
- Request actions: set/remove headers, absolute-URL redirect, delay, and a local mock (status/headers/body).
  Mock responses are recorded as `protocol=mock`; response header set/remove actions apply to real and mock
  responses. h1 response heads are rebuilt when a rule edits them so the wire matches the capture.
- Rules run on both client paths (HTTP/1.1 and MITM h2) and before either upstream protocol is chosen.
  `GetRules`/`SetRules` carry the JSON document; `htk rules show|set --file` cover the CLI.
- Desktop: the rail's rules button opens an editor with match fields, request/response header blocks,
  redirect, delay, mock status/body, enable toggle, add/delete and Save (live apply).
- Verified: a `mock.test` rule returns 418 without touching an origin; a redirect rewrites the path and
  adds/removes headers; response headers are edited/removed on the wire; an h2 client receives a mock; a
  hand edit of `rules.json` changes the mock status after reload.

## S1ad — Capture filter bar + saved views: **PASS**

- The list gained a client-side filter bar between the column header and the rows: method
  (Any/GET/POST/PUT/PATCH/DELETE/Other), status class (Any/2xx/3xx/4xx/5xx) and case-insensitive host
  contains. It filters whatever rows the screen currently holds, so it composes with daemon search; it shows
  visible/total, a Clear action, and a dedicated “No requests match the filters” empty state with Clear.
- Selection is remapped whenever a filter changes: the selected source row stays selected while visible and
  is cleared otherwise. Up/Down navigation, reveal-on-step and follow all operate on the filtered list. A
  selection that stops matching after a live status update is cleared on the next frame as well.
- Saved views: the filter bar's **Views** panel saves the current filter under a name, applies a saved view
  and deletes one. The store is `~/.htk/views.json` (parent directories created on demand); missing,
  unreadable or malformed files fall back to an empty list, and the path is injectable for tests.
- UI-only: no proto, daemon or core changes; no new packages.
- Verified: `test/capture_filter_test.dart` covers every method/status dimension, combinations,
  case-insensitive and trimmed host matching, source-index preservation, JSON tolerance and temp-path
  save/load; widget tests cover method/status/host filtering, Clear, the filtered empty state, selection
  keep/clear, filtered keyboard navigation, and a save/apply/delete round-trip through a temp store.
  `flutter analyze` clean; `flutter test` 62 passed, 1 skipped.

## S1ac — Rules follow-ups (cumulative, response rewrite, WebSockets, breakpoints): **PASS**

- **Cumulative matching.** `RuleStore::matching_rules` returns every enabled match in file order and both
  client paths apply them in sequence: request header set/remove accumulate, delays sum and clamp at 10 s,
  the last redirect wins, and the first mock stops later rules. Response header actions from every applied
  rule run in order. The editor copy now says "All matches apply in order; first mock wins".
- **Response rewriting.** `response_status` (validated 100..=599) and `response_body` (UTF-8 text) rewrite
  an upstream response on both client paths and for both upstream protocols. The body is buffered up to
  10 MiB (h2 responses read all DATA before HEADERS), `Content-Encoding`/`Transfer-Encoding`/`Content-Length`
  are replaced, a correct `Content-Length` is set, and the replacement is captured. Larger bodies skip the
  override with a warning and relay normally.
- **WebSockets.** RFC 8441 extended-CONNECT handshakes apply delay, request header set/remove and the last
  redirect (rejecting non-http(s)), and response header actions edit the origin's 101 before capture.
  Mocks do not apply to WebSockets in v1.
- **Breakpoints.** `pause_request` registers the request in a shared `PauseStore` (method, URL, headers,
  bounded body, rule name) and waits up to the configured pause timeout (`--pause-timeout-secs`, 120 s
  default). `ListPaused`/`ResolvePaused` expose CONTINUE (with optional
  header/body replacement) and ABORT (403, captured as `protocol=aborted`); a timeout continues unchanged.
  The desktop rail's pause button opens the breakpoint panel.
- Verified: cumulative headers reach the origin and post-mock rules do not run; 404 status-only and 201
  body+status overrides through h1; h2 client override against h1/h2 origins; a 10 MiB+1 body skips the
  override; a valid `wss` redirect/header rewrite on the extended CONNECT; continue/abort/timeout through
  the proxy plus a daemon RPC round-trip.

## S1ad — Response breakpoints and binary response bodies: **PASS**

- **Response breakpoints.** `pause_response` (independent of `pause_request`) buffers the upstream response
  after rule rewriting (headers + body, 10 MiB cap) and registers a `PauseStore` entry with
  `direction=response`, status, method, URL, headers, the full body, its length and the rule name. The
  buffered response is the one the client sees: rules apply first, then the pause. A body above the cap
  skips the pause with a warning and relays untouched. Mocks still win. Timeouts (configured with
  `--pause-timeout-secs`, 120 s default) send the buffered response unchanged.
- `ResolvePaused` now carries an optional `override_status`; CONTINUE applies status/headers/body and
  re-frames with an exact `Content-Length` (dropping `transfer-encoding` and, when the body changes,
  `content-encoding`). ABORT answers 502 and records the exchange as `protocol=aborted`. The proto additions
  are additive: `PauseDirection`, `PausedRequest.direction/status`, `ResolvePausedRequest.override_status`.
- **Binary/multipart response bodies.** `response_body_base64` is validated at save time, decoded on apply,
  and takes precedence over the UTF-8 `response_body`. A replaced body drops
  `content-encoding`/`transfer-encoding`/`content-length`, gets a correct `Content-Length`, and a multipart
  upstream `content-type` is retagged `application/octet-stream` unless a rule sets one explicitly (so a
  browser does not try to parse edited bytes as multipart). The replaced bytes are captured.
- **Desktop.** The breakpoint panel shows the direction, and for responses the status, headers and a body
  editor with a base64 toggle (enabled automatically for non-UTF-8 bodies); Continue sends the status /
  headers / bytes and Abort asks the daemon to fail the response. Refresh stays manual. The rules editor
  gained a `pause_response` toggle and a base64 body field.
- Verified: continue-unchanged, status/header/binary-body override, abort and timeout on the h1 client;
  continue/override/abort through both an h1 and an h2 client; an h2 upstream paused from an h1 client;
  base64 rules (including multipart retagging and explicit `content-type`) and invalid-base64 rejection;
  widget tests for response-pause rendering and the resolve payload.


## S1aa — Request trailers and trailer-aware search: **PASS**

- Request trailers are no longer discarded: h1 chunked bodies parse them, h2 request streams read
  `RecvStream::trailers`, and both are captured on `Exchange.request_trailers` (migrated SQLite column,
  `StoredExchange`/`ExchangeCompleted`, UI table) and forwarded upstream. h1 upstreams switch to a chunked
  body with a trailer block; h2 upstreams send `send_trailers`.
- The FTS index is version 2 and now includes request/response trailers alongside headers. Existing stores
  detect the old version, drop and rebuild the index once, and keep searching. `htk tail --text` now matches
  headers and trailers too.
- Verified: h2 client → h2 origin request trailers echoed back (`x-req-trailer: abc`) and stored; h1
  chunked body/trailer unit tests; a v1 store migrated to v2 and existing searches still return results.

## S1z — Trailers, and no server push: **PASS**

- Response trailers are now first-class: `Exchange.trailers` (serde-defaulted), a migrated SQLite `trailers`
  JSON column, `StoredExchange.trailers`, `ExchangeCompleted.trailers`, and a read-only **Response trailers**
  table in the Headers tab.
- All four paths carry them: h1 origin → h1 client (chunked trailer block, also captured), h1 origin → h2
  client (parsed from chunked framing and sent with `send_trailers`), h2 origin → h1 client (chunked, since a
  Content-Length response cannot express trailers) and h2 origin → h2 client (`RecvStream::trailers` →
  `SendStream::send_trailers`). Content-Length h1 responses keep trailers in the capture only.
- Request trailers remain unsupported (the request path buffers bodies before upstream).
- HTTP/2 server push is explicitly disabled to origins (`ENABLE_PUSH=0`) and never offered to clients: Chrome
  removed push in 106, so surfacing pushed streams would add complexity with no practical consumer.
- Verified with a gRPC-style `grpc-status: 0` + `grpc-message: OK` pair over both origin kinds, through both
  the h1 and h2 client paths, including storage and the UI table. Migration of a pre-trailers store defaults
  existing rows to `[]`.

## S1y — HTTP/2 on the client side of the MITM: **PASS**

- The MITM acceptor now offers `h2` and `http/1.1`; connections that negotiate h2 are served by a
  `h2::server` loop where each stream is one exchange. Request bodies are read under flow control and
  response DATA is written with capacity waits; h1 and h2 upstream fetches share the same acquisition
  logic, so an h2 client can talk to an h1-only origin.
- Extended CONNECT (RFC 8441) is enabled: a WebSocket arrives as `CONNECT` + `:protocol=websocket`, the
  proxy upgrades to the origin over HTTP/1.1, returns 200 on the h2 stream, and relays DATA both ways while
  feeding the existing WebSocket frame parser and capture. Frames that arrive with the 101 are seeded into
  the parser.
- Clients that omit SNI (IP literals) get a certificate for the CONNECT target via a fallback in the SNI
  resolver; `--upstream-ca <pem>` adds custom origin roots for local/enterprise origins.
- Verified end to end: headless Chrome browses `https://example.com` through the proxy and both exchanges
  are stored with `protocol=h2`; curl `--http2` handles GET/POST (200 KiB upload), streaming and a 200 KiB
  download; an h1-only client still works. `tests/h2_client.rs` covers CONNECT + TLS + h2 against h1 and h2
  origins, request/response bodies, and extended-CONNECT WebSocket frames in both directions.

## S1x — Upstream protocol in captures: **PASS**

- `Exchange` gained a serde-defaulted `protocol` (`h2` / `http/1.1`); SQLite adds a migrated `protocol`
  column, `StoredExchange` gained `http_version = 14`, and live `ExchangeStarted` events report it.
- The inspector marks h2 exchanges with an `H2` badge and lists `Protocol` in Overview; stored/session rows
  carry the value too, so historical and search-result rows badge correctly.
- HAR export now reports `HTTP/2.0` for h2 exchanges instead of always `HTTP/1.1`.
- Verified end to end: a Cloudflare exchange stored `h2`, a replay of it stored `http/1.1`, and the search
  index/store round-trips the value.

## S1w — Desktop interaction polish: **PASS**

- Cmd/Ctrl+F focuses the capture search, Escape clears it, and Up/Down step the selected row
  (clamped, scrolled minimally into view); arrow handling is skipped while an `EditableText` owns focus.
- Follow now follows the scroll position: within 2 px of the bottom it is on, farther away it is off. The
  toolbar toggle still forces it on and jumps to the newest row.
- Overview gained Copy URL / Copy as cURL (quiet buttons, inline "Copied" pill, no snackbars). cURL skips
  hop-by-hop and pseudo headers and omits header values containing quotes or line breaks; the row model now
  carries its scheme so non-loopback plain HTTP copies correctly.
- Session picker shows relative start times and a `current` marker; paused + empty shows a Resume empty
  state; the status bar colours recording/paused/historical states.
- Verified with widget tests: clipboard text is asserted exactly, key events drive selection, drag scroll
  toggles Follow, helpers cover URL/curl/time/clamping. `flutter analyze` clean, 32 tests pass (1 skipped).

## S1v — HTTP/2 upstream: **PASS**

- Origin connections now advertise `h2` first via ALPN. The client-facing side stays HTTP/1.1, so each
  exchange is translated: `:authority` replaces `Host`, hop-by-hop headers (`connection`, `te`, `upgrade`,
  proxy credentials, `expect`) are dropped, and `content-length` is recomputed from the body actually read.
- One multiplexed h2 connection per origin lives in the pool as an `h2::SendRequest` clone; the driver task
  is spawned once. A pooled sender that died while idle (`ready`/`send_request` error) is evicted and the
  request retried on a fresh connection before any bytes were sent.
- Request bodies are sent under h2 flow control (reserve/poll capacity), with 1 MiB stream and 4 MiB
  connection windows; a 256 KiB upload test and a real 300 KiB POST through the proxy pass.
- Response DATA frames are relayed raw when `content-length` is known, otherwise with chunked framing
  added for the h1 client; `HEAD`/204/304 stay bodyless. A short body closes the client connection rather
  than poisoning the next keep-alive response.
- WebSocket upgrades and `htk replay` force `http/1.1` ALPN (both write h1 bytes); otherwise the expanded
  ALPN list would have broken them.
- Verified end to end: Cloudflare reports `http=http/2` to the origin, Google/Cloudflare/httpbin (GET, POST,
  streaming, gzip, 200 KiB download, 204/304/HEAD) work through the proxy, 8 parallel requests multiplex,
  and replay still returns `200`. `record_exchange` logs `protocol=h2` or `http/1.1`.

## S1u — Capture search + retention: **PASS**

- `exchanges` gained an FTS5 external-content index plus insert/delete/update triggers, so normal capture
  writes keep it in sync; stores created before the index are rebuilt once on open. FTS5 is best-effort:
  without it, search falls back to parameterised `LIKE` scans instead of failing to open.
- Query building quotes every whitespace token and ANDs prefix matches, which makes `api.example.com`,
  header values and status codes searchable without leaking FTS syntax.
- `SearchExchanges` + `htk search` return newest-first stored exchanges; the desktop command bar debounces
  into the same RPC and shows a snapshot with a Clear bar (live events are ignored while searching).
- Retention prunes at startup and when a session stops: newest N finished sessions, N exchanges per
  session (including the session-less bucket), recount counters, delete orphaned WebSocket frames, and
  remove unreferenced bodies older than a day. Exchanges are never trimmed while a session records.
- Verified end to end: two proxied requests (one with `X-Trace: abc123`) were found by URL, header value and
  status; restarting with `--max-session-exchanges 1` logged a prune and left one match.

## S1t — Editable request headers before replay: **PASS**

- The Headers tab renders request headers as editable key/value rows built on a new `HtkTextField`
  primitive (`EditableText`, no Material decoration, no Overlay dependency).
- Edit, add, remove, per-row reset and reset-all are per-selected-exchange UI state; the captured
  exchange is never mutated. Edits are discarded when another row is selected.
- Replay sends the edited list as `override_headers` plus removed captured names as `remove_headers` only
  when dirty; otherwise both are empty so the daemon keeps the stored headers. Widget tests cover edit,
  remove and reset-all paths.
- Removing a header initially could not reach the wire (the daemon merged replace-or-append by name), so
  the proto gained `remove_headers`; the daemon also records the headers actually sent, not the originals.
  Duplicate captured names were already collapsed to a map by the model.

## S1s — WebSocket frame capture: **PASS**

- The tunnel now parses frames in both directions while relaying bytes (masking, extended lengths, split
  delivery, zero-length and control frames) and stores direction, opcode, length, timestamp and a 256 B preview.
- Sequences are shared across directions (a per-direction counter caused one side to overwrite the other in
  `(exchange_id, sequence)`).
- Frames that arrive in the same packet as the `101` head are seeded into the parser instead of being dropped.
- Flushed to SQLite every ~500 ms and on close; `GetWebSocketFrames` serves them and the inspector gained a
  **Frames** tab (refresh).
- Verified end to end: tunnel test captured a client `ping` and a server `hello`, both directions, in the store.

## S1t — WebSocket frame payloads: **PASS**

- Frame payloads are now captured for inspection: each frame retains up to **1 MiB** and the exchange has one
  **32 MiB** payload budget shared by both directions (`MAX_FRAME_PAYLOAD`, `MAX_EXCHANGE_PAYLOAD` in
  `ws.rs`). The relay path is untouched: bytes still reach the peer immediately and only an observer copy is
  buffered.
- Frames over the per-frame cap keep the first 1 MiB; once the exchange budget is spent later frames keep
  metadata and the 256 B preview but store no payload. Both cases set `payload_truncated` and the full frame
  `length` remains recorded. Zero-length and control frames have no payload blob and are not flagged.
- Payloads go through the existing content-addressed blob store (`put_blob`, zstd + SHA-256 dedupe). New
  `ws_frames` columns `payload_blob`, `payload_truncated` and `payload_size` are migrated in place; `ws_frames()`
  still returns metadata only and callers fetch bytes via `GetBlobRange`.
- Blob GC (both `prune` and `DeleteSession`) now counts `ws_frames.payload_blob` references, so frame payloads are
  removed with their frames or session while shared blobs referenced elsewhere survive.
- `GetWebSocketFrames` populates `payload_blob_id`, `payload_truncated` and `payload_size`. Verified end to end:
  the h1 tunnel test reads back the exact `ping`/`hello` payloads in both directions and the RFC 8441 test reads
  back the greeting and echoed frame; parser and store unit tests cover truncation, budget, migration and GC.

## S1r — Replay from the UI: **PASS**

- `ReplayExchange` remains the engine; the daemon now records each replay as a fresh exchange (`rp_…`) into
  the active session, so it appears in the list and survives in the store.
- Dart client gained `replayExchange`; the inspector has a **Replay** button in the body toolbar. If the
  Monaco body was edited, the editor value is sent as `override_body_bytes`; an editor that is still loading
  can never send an empty body by accident.
- Verified: widget test asserts the RPC id and result text; the real smoke test replays the captured request,
  gets 200, and sees the new row arrive over the live stream.

## S5 — Monaco editor seam: **PASS**

- Monaco 0.52 runs in a macOS WKWebView (`webview_flutter` 4.14.1, official plugin) with the product theme.
- Probe (`flutter run -d macos -t lib/monaco_probe.dart`) loads a **2 MB JSON** document: ready in **407 ms**,
  `getValue()` round-trip in **12 ms** over the JS bridge.
- The live inspector's Body tab uses Monaco with language detection (json/html/xml/js/css/plaintext); binary
  bodies fall back to a plain read-only view.
- Monaco 0.52.2 is now **vendored** in `assets/monaco/` (no CDN, no network at runtime): probe loads 2 MB in
  **449 ms** (release 382 ms) with a 12 ms round-trip. Adds ~13 MB of assets; workers fall back to the main
  thread because `file://` pages have a null origin.
- Edits are wired to replay (S1r); WebView panes cannot be exercised in `flutter test` (verified by the probe).

## S1q — Keep-alive + upstream pool: **PASS**

- Responses are framed explicitly (Content-Length, chunked, close-delimited) instead of relayed to EOF, so both
  sides can be reused. The proxy no longer forces `Connection: close` upstream.
- Client connections loop for multiple requests (60 s idle timeout); upstream connections are pooled per
  scheme/host/port (30 s idle, 8 per host) with one retry for stale sockets.
- Verified: two requests over one client connection used **one** origin connection (`tests/keepalive.rs`);
  `Connection: close` still terminates; HTTPS e2e sent two requests over one tunnel and captured both.
- Bench (1 KB, loopback): throughput unchanged within host noise (22.9k/22.1k req/s at c16/c32), but the c32
  **p99 dropped from 5.46 ms to 1.69 ms**. The bench client still opens one connection per request, so the
  client-side reuse gain is not reflected there.

## S1q — Session rename/delete + HAR export from the picker: **PASS**

- `RenameSession { session_id, name } → Session` trims the name, rejects an empty one with `INVALID_ARGUMENT`,
  persists it in SQLite and updates `CaptureBus`'s live active-session copy so pause/resume/stop report the new
  name without a restart. The active session is renameable.
- `DeleteSession { session_id } → Empty` rejects the active (recording or paused) session with
  `FAILED_PRECONDITION`, then removes the session row, its exchanges and their `ws_frames`, and every blob no
  remaining exchange references. Content-addressed bodies shared with other sessions survive. The blob GC is
  one helper used by both `prune` (1-day grace, unchanged) and explicit deletes (immediate orphans).
- CLI: `htk sessions rename --session <id> --name <name>` and `htk sessions delete --session <id>` (listing
  stays `htk sessions`). RPCs are additive; Dart protos regenerated.
- Desktop: the session picker gives non-active sessions inline **Rename** (via `HtkTextField`), **Export HAR**
  and **Delete** (two-step confirmation). Export calls `ExportSession`, fetches the HAR blob and writes
  `~/Downloads/htk-<safe-session-name>.har` (Downloads created if missing, `$HOME` fallback), showing the path
  inline; deleting the selected historical session selects the active one again.
- Verified: store tests (rename persistence, exchange/frame cascade, shared blob survival, orphan removal),
  daemon RPC tests (trimmed active rename, blank/missing errors, active delete rejection, historical delete),
  model tests (rename/delete/selection, HAR file write into an injected directory) and a widget test for the
  whole picker flow.

## S1p — Session history + picker: **PASS**

- `GetSessionExchanges` (limit clamp 1–5000) reads a session's exchanges from SQLite, oldest first, with
  headers, sizes, timings and blob refs.
- The live UI's session chip opens a picker: name, id, state (recording/paused/closed), request and byte counts.
  Selecting a session loads its stored rows; live events continue only for the active session.
- Verified in the real smoke test: refresh sessions → select the current session → stored rows reload; widget
  tests cover the picker.

## S1o — WebSocket pass-through: **PASS**

- Upgrade requests keep `Upgrade: websocket` and send `Connection: Upgrade`; the proxy no longer forces
  `Connection: close` on them.
- On `101 Switching Protocols` the response head is relayed and both directions are spliced with
  `copy_bidirectional`; the handshake is recorded as a captured exchange (status 101) immediately, so it shows
  in the UI even while the socket stays open.
- Verified against a local echo origin: handshake → 101 with `Upgrade`, `ping` echoed through the tunnel, and
  a `101 /socket` capture record appears.
- Stage 1 only: frames are not parsed and byte totals are logged, not stored; a WS badge is shown in the
  inspector.

## S1n — Compressed bodies: **PASS**

- Captured bodies are decoded from `Content-Encoding` before storage (`gzip`, `deflate`, `br`, `zstd`,
  stacked encodings in reverse order) with a 4 MiB decoded cap; corrupt/unknown encodings fall back to the
  raw bytes so capture never loses data.
- Verified: a gzip response (412 B on the wire) is stored as 577 B of `<!doctype html>…`, so the inspector
  shows text instead of `<binary>`.
- Unit tests: gzip, zlib deflate, stacked gzip, unknown/corrupt fallbacks.

## S1m — Pause/resume: **PASS**

- `PauseSession`/`ResumeSession` toggle recording without closing the session; `SessionState::Paused` is
  reported and the active subscription keeps working.
- `htk pause` / `htk resume` mirror it in the CLI.
- Verified end to end in the Dart smoke test: capture → pause → request relays but adds no row → resume →
  next request is captured in the same session.
- UI: toolbar Pause/Resume plus an auto-follow toggle.

## S1l — Persistent CA: **PASS**

- `Ca::load_or_create` reuses `<ca-dir>/ca-key.pem` (0600) and leaves `ca.pem` untouched when it exists.
- Two consecutive daemon starts produced an identical `ca.pem` hash; HTTPS through the proxy still verified
  with that file after the restart.
- Unit tests cover key/cert stability, key permissions and a pre-existing `ca.pem`.

## S1j — Replay + HAR export: **PASS**

- `ReplayExchange` now returns `ReplayResult { started, completed }`; replay rebuilds the stored request
  (method, URL, headers minus hop-by-hop, body blob), sends it directly to the origin over HTTP/1.1 with a
  30 s timeout, and reports the response.
- `htk replay --id <exchange> [--header k:v] [--remove-header name] [--body file]`; header overrides replace
  rather than duplicate, optional removals drop captured headers, `Host`/`Content-Length` are recomputed.
- `ExportSession` writes HAR 1.2 via `har.rs` (text inlined, binary base64), stores it as a blob and returns it;
  `htk export --session <id> --out file.har`.
- Verified on the merged build: capture → replay `200` with the original 13 B body; export → 2337 B HAR with
  1 entry, correct request/response and `"hello replay\n"` inlined.
- Known gaps: HTTPS replay compiles but the e2e used HTTP; no redirect following or HTTP/2; gzip/br bodies are
  exported base64 rather than decoded.

## S1k — Capture batching: **PASS**

- Bounded queue (8192) + background writer: ≤ 256 events or 50 ms per batch, one JSONL write/flush and one
  SQLite transaction per batch, file/SQLite work on `spawn_blocking`; full queue drops and counts instead of
  blocking; `flush`/`flush_blocking` for shutdown and tests.
- `record()` p99: **4216 µs → 22.5 µs** (JSONL) and **8355 µs → 14.3 µs** (SQLite, 32-thread harness).
- End-to-end loopback p50/throughput unchanged within host noise (host was heavily loaded); the tail lived in
  `record()`, which is now sub-microsecond. Written up in `docs/phase-1/batching.md`.
- Follow-ups at the time: `put_body` was still synchronous on the request path (moved to the async body
  writer in S1v); no signal handler, so SIGINT could lose up to one batch.

## S1i — Session control: **PASS**

- `sessions` table + `exchanges.session_id` (migration); `Store` creates, ends and lists sessions and keeps
  per-session request/byte counters.
- `CaptureBus` gates recording: while stopped, exchanges are relayed but never written to JSONL, SQLite or
  the event stream; bodies are not stored either.
- `StartSession` is idempotent while recording; `StopSession` ends it; `ListSessions` + `htk sessions` list them.
- `StreamEvents` resolves the active session (or a requested one) and filters events by `exchange.session_id`.
- Verified: start `demo` → 1 request/589 B captured; `stop`; a request while stopped returned 200 but added
  nothing; start `second` → its own request captured and counted; `sessions` shows one recording, one closed.

## S1h — Storage slice: **PASS**

- `Store`: SQLite (WAL) for exchange metadata, content-addressed blobs (`sha256`, zstd when smaller),
  byte-range reads, dedupe, unit tests.
- Proxy captures request/response bodies up to 1 MiB, removes chunked framing before storing, and attaches
  `BlobRef`s to the exchange.
- `ExchangeCompleted` carries body refs; `GetBlobRange` + `htk get-blob` fetch them over UDS.
- Verified end to end: a chunked 589 B response was stored as a 577 B blob starting `<!doctype html>`, and the
  full body plus a 40-byte range were read back through gRPC.

## S1g — UDS transport + server-side filters: **PASS**

- Control plane now defaults to `~/.htk/htk.sock` (0600) via `serve_with_incoming`/`connect_with_connector`;
  `--grpc` keeps TCP for Windows.
- Session id validated (`unknown session` → `NotFound`); filters (include/exclude host, methods, status
  classes, text) are applied before events leave the daemon.
- Verified: `htk tail --host example.com --method GET` while three requests were captured (two example.com,
  one example.org) printed only the two example.com exchanges; the JSONL still held all three.
- Unit tests cover host extraction, suffix matching, excludes, method/status/text filters.

## S1f — Daemon RPC slice: **PASS**

First vertical slice of Phase 1, proven end to end:

- `htk-proto` now generates prost types plus tonic client/server from `proto/htk.proto`.
- `htk daemon` hosts the proxy and a gRPC `CaptureService`; the proxy publishes every `Exchange` onto a
  `CaptureBus` (broadcast) alongside the JSONL sink.
- Auth: bearer token auto-generated at `~/.htk/daemon-token` (0600); a wrong token returns
  `Unauthenticated`.
- Verified transcript (`htk tail` while curl used the proxy):

```
attached to sess_local (tail)
→ GET http://example.com/
  4 request headers, 12 response headers, status 200
← 200 GET http://example.com/ (269 ms, 589 B)
→ GET https://example.com/
  3 request headers, 12 response headers, status 200
← 200 GET https://example.com/ (365 ms, 589 B)
```

- Still stubbed: `get_blob_range`, `replay`, `export`, real stop-session control, UDS transport.

## S1e — HAR conformance suite: **PASS**

25 fixtures covering status codes, methods, body framing (content-length/chunked/EOF), 64 KB bodies, duplicate
headers, query/percent-encoded URLs, and capture redaction. All pass; the harness was verified to fail on a
deliberately corrupted expectation. See [`conformance.md`](conformance.md).

## S1c — Benchmark baseline: **PASS** — see [`benchmark.md`](benchmark.md)

| Profile | direct p50 | proxied p50 | Overhead |
|---|---|---|---|
| Loopback, 1 KB, c16 | 0.304 ms | 0.663 ms | +0.36 ms (+118%) |
| Loopback, 64 KB, c16 | 0.363 ms | 0.952 ms | +0.59 ms |
| 20 ms RTT, 1 KB | 22.49 ms | 23.35 ms | +3.8% |
| 50 ms RTT, 1 KB | 52.72 ms | 52.85 ms | +0.3% |

Loopback throughput: ~22k req/s proxied (JSONL capture enabled). Gate updated in `PLAN.md` to a profile-aware
form, because a sub-millisecond denominator makes percentages meaningless.

## Baselines to carry into Phase 1

| Metric | Value |
|---|---|
| Debug binary size | 19 MB (`htk`, debug) |
| Release lib size (Android) | 590 KB (`libhtk_core.so`) |
| Proxy overhead @ 20 ms RTT | +3.8% p50 (+0.86 ms) |
| Proxy throughput (loopback, JSONL) | ~22k req/s |

## W1 — WebSocket payload search + breakpoint polish: **PASS**

Follow-on to the WebSocket inspector and breakpoint slices, validating two risky edges before the
next parity wave.

**Search/index design.** Text-frame payloads (opcode 1, valid UTF-8) are copied into
`ws_frames.payload_text` by the frame writer when the batch is stored; the bytes still live in the
content-addressed payload blob and `ws_frames()` never reads either. A dedicated external-content FTS5
table (`ws_frame_search(payload_text)`, `content='ws_frames'`, `content_rowid='rowid'`) is maintained by
INSERT/DELETE/UPDATE triggers under the existing `recursive_triggers` setting, so `INSERT OR REPLACE`,
session deletes and retention cascade all keep it consistent. `ws_fts_version` rebuilds the index once
on upgrade. Binary and continuation frames are excluded at bind time (and again by `opcode = 1` in the
query). Frames captured before the column existed have `payload_text IS NULL` and are deliberately not
backfilled — no query scans payload blobs. `GetWebSocketFramesRequest` gained additive `query` (empty =
no filter); `GetWebSocketFramesResponse` gained `matched` and `total`. FTS token prefixes are
case-insensitive; a SQLite build without FTS5 falls back to `instr(lower(payload_text))`.

**Frames tab.** The search scope toggle switches Preview (local, 256 B) vs Full payload (daemon,
per-exchange). Full mode debounces 250 ms, calls the daemon, and shows "N of total matching"; direction
and kind filters stay local and compose with the result page. The selected sequence (and a last-known
frame snapshot) survive refreshes and payload searches. Preview search is unchanged.

**Breakpoints.** The rail badge now polls `ListPaused` every 1 s (previously 2 s); opening the Paused page
and resolving a breakpoint already refresh immediately, so the documented remaining bound is one tick for
a pause that arrives while another page is open. `pause_body_limit_bytes` joins the settings JSON
(default 10 MiB, 256 MiB ceiling, `0` keeps no body) and is applied to `PauseStore` at daemon startup.
The paused panel shows the cap in its truncation note. Continue without edits sends no body override, so
the proxy reuses the already-buffered response instead of re-buffering/replacing the preview. The
existing breakpoint integration (`tests/pause.rs`) proves a 5 B cap truncates the panel copy while
Continue still writes the full 13 B body.

**Evidence.** `store.rs` tests (text/prefix matches, binary excluded, REPLACE index maintenance, legacy
store migration), daemon RPC test (`query` + counts + preserved fields), `tests/websocket.rs` end-to-end
index, `tests/pause.rs` cap/continue, settings round-trip/default/bounds, and desktop widget tests
(payload-mode debounce/counts/filter composition/selection, 1 s badge poll, truncation note, no
unchanged override). `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`,
`cargo test --workspace` + the ignored scale test, `flutter analyze` and the full `flutter test` suite
are green.
