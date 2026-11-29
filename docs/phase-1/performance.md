# Phase 1 performance — async frame/body capture, budgets, scale evidence

Companion to `batching.md` (exchange batching). This note covers WebSocket frame
capture, async HTTP body blobs, the configurable payload budgets, and the
scale/benchmark numbers used as evidence for the Phase 1 performance slice.

## Async frame capture

Before this slice, every WebSocket flush (about twice a second at the time, now
every 100 ms or 200 buffered frames) called `CaptureBus::record_frames` on the
proxy task. That function
hashed each payload with SHA-256, zstd-compressed it, wrote a blob file, inserted
a `blobs` row and finally opened a SQLite transaction for the frame rows. On a
busy socket those writes ran on the same task that relays bytes, so a slow disk
stalled the tunnel.

Now the proxy task only enqueues:

```
pump_websocket / h2 tunnel  --(frames moved into a batch)-->  bounded queue (512)
                                                                   |
                                                       frame writer task
                                                                   |
                                        spawn_blocking: put_blob + insert rows
```

- One `FrameBatch` = one flush window (exchange id + parsed frames, payload
  `Vec<u8>`s moved, never cloned). `record_frames` takes `&mut Vec<CapturedFrame>`
  and always leaves the caller's buffer empty, so the proxy retains no payload
  bytes after the call.
- The frame writer is a dedicated task with the same lifecycle pattern as the
  exchange writer: a bounded `mpsc` queue, a `Flush` marker for tests and
  shutdown, and a `Drop` that performs a 500 ms best-effort blocking flush.
- Batches are coalesced (up to 32 per commit) and committed on Tokio's blocking
  pool: payload blobs first (deduplicated/compressed by the store), then one
  SQLite transaction for every batch (`Store::insert_ws_frames_batch`). No async
  worker ever touches the database or the filesystem.
- Ordering per exchange is preserved: a single consumer drains the queue in
  enqueue order, and `INSERT OR REPLACE` keeps sequence numbers idempotent.
  Directions of one exchange may interleave, exactly as their sequences do.
- Queue full or writer stopped: the batch is dropped, `dropped_frames()`
  increments, and a warning is logged at most once per second. The proxy task
  never blocks, and a burst costs one warning, not one per frame.
- `CaptureBus::flush()` / `flush_blocking()` drain both writers, so `htk stop`,
  tests and shutdown see every frame that was enqueued before the call.
  Connection close ends with a final enqueue at the relay loop, so the last
  frames are already in the queue (and drained shortly after) before the tunnel
  task exits. The daemon additionally selects on SIGINT/SIGTERM and runs a
  500 ms async drain before returning, which is the path that actually runs when
  the app stops it; the writer handles' `Drop` flush covers other embeddings.

Frame capture remains strictly observational: parser semantics, previews,
truncation flags and the per-frame/exchange caps are unchanged.

## Async HTTP body blobs

`put_body` used to run on the proxy task and did all of the work there: SHA-256,
dedupe lookup, zstd, the blob file write and the `blobs` row insert. A response
body under `max_body_bytes` therefore paid a file write and a SQLite commit
before the exchange was recorded. Now the proxy task only hashes, dedupes and
copies:

```
proxy task  --(hash + size + dedupe, bytes moved)-->  bounded queue (64 bodies / 256 MiB)
                                                                |
                                                      body writer task
                                                                |
                              spawn_blocking (batches of 16): zstd + file + blobs row
```

| Concern | Behaviour |
|---|---|
| Caller work | SHA-256, `try_blob_ref` (best-effort, never waits on a busy store), in-flight dedupe, one copy of the bytes; returns the final `BlobRef` |
| Queue | bounded `mpsc`, 64 bodies **and** 256 MiB of uncompressed bytes (`BODY_QUEUE_CAPACITY`, `BODY_QUEUE_MAX_BYTES`) |
| Batching | up to 16 bodies per blocking commit (`BODY_BATCH_MAX`) |
| Queue full | `try_send` drops the body, `dropped_bodies()` increments, one warning per second; the exchange still records the real byte length and has no body ref |
| In-flight dedupe | a content-hash set shared by the proxy tasks; a duplicate returns the same ref without a second queue slot |
| Store dedupe | the caller tries `Store::try_blob_ref` (skips the lookup when the store lock is busy) and the writer repeats the authoritative dedupe before writing |
| Reader | `CaptureBus::get_blob_range` retries once after waiting up to 3 s (`BODY_INFLIGHT_WAIT`) for an in-flight body; direct `Store` reads are unchanged |
| Flush/shutdown | `flush`, `flush_blocking` and the writer handle's `Drop` drain the body queue like the other writers |
| No Tokio runtime | `put_body` falls back to synchronous `Store::put_blob` (embedding outside Tokio) |

### Compression policy

`put_body` must name `BlobRef.compression` before the writer runs, so the
choice cannot depend on the compression ratio:

- bodies **< 256 bytes** (`BODY_ZSTD_MIN_BYTES`) are stored raw (`compression:
  "none"`),
- bodies **≥ 256 bytes** are always stored zstd (`compression: "zstd"`).

The writer stores exactly the advertised representation, so the ref always
matches the row. Trade-off: an incompressible body above the threshold pays the
zstd frame overhead (a few bytes to a few percent) instead of falling back to
raw; small bodies stay raw because the frame overhead would dominate. Existing
store rows win over the policy: when the caller's best-effort lookup finds the
body already stored, its ref reports the compression actually on disk (a
locked store defers that check to the writer).

### Body-write measurements

The loopback benchmark captures no HTTP bodies (its bus is JSONL-only and
`max_body_bytes = 0`), so it cannot show this change. A temporary release-build
harness (deleted after the run) measured 1,000 distinct 1 KiB bodies on the same
host, comparing the old caller-side cost (`Store::put_blob`) with the new
`CaptureBus::put_body`; bodies were enqueued in batches of 8 with a 10 ms drain
between batches, and the run shed zero bodies:

| Path | p50 | p95 | p99 | mean |
|---|---|---|---|---|
| before — synchronous `Store::put_blob` | 91.5 µs | 252.3 µs | 846.4 µs | 142.7 µs |
| after — `CaptureBus::put_body` | 9.6 µs | 51.8 µs | 81.0 µs | 15.2 µs |

`flush()` drained the 1,000 queued bodies in 0.1 ms (the commits had already
run in the background during the drain windows). The caller still pays hashing
and a copy; it no longer pays compression, file I/O or the SQLite commit, and
its tail is no longer coupled to disk latency.

## HTTP/3 upstream (SVCB/HTTPS + Alt-Svc, 0-RTT)

The first request to a fresh origin may pay one asynchronous DNS query
(`HTTPS`, then `SVCB` if HTTPS has no answer). A usable `h3` record goes
straight to QUIC; otherwise the response's `alt-svc: h3=…` seeds the cache for
the next request. Answers are cached per origin for the record TTL, empty
answers for 60 s, and a failed h3 endpoint is suppressed for 30 s. Warm origins
reuse one pooled h3 connection per alternate authority (one UDP endpoint per
address family).

| Path | Behaviour |
|---|---|
| Discovery | SVCB/HTTPS first (default `--h3-svcb on`), then a fresh Alt-Svc entry, then h1/h2. `alpn` must include `h3`; lowest usable priority wins; alias mode follows up to 3 hops; `port`, `ipv4hint`, `ipv6hint` and `no-default-alpn` are honoured; IP-literal origins skip DNS. The resolver is async and injectable; tests never query real DNS |
| Cache | Positive answers use the record TTL (capped at 24 h), empty/error answers 60 s of negative caching, and a failed target 30 s of suppression before it is rediscovered |
| First request (no DNS h3) | h1/h2 over TCP, exactly as before; response headers are scanned for `alt-svc` (including bracketed IPv6 authorities) |
| Later requests | pooled h3 connection; request HEADERS, then DATA as it arrives |
| 0-RTT | bodyless `GET`/`HEAD` only (default `--h3-0rtt on`): HEADERS are sent on `Connecting::into_0rtt()` when a ticket exists. The client waits for the handshake result; rejection discards the early data and retries once at 1-RTT. POST/PUT/DELETE, CONNECT/WebSockets and bodies never use 0-RTT, so nothing non-idempotent is replayed |
| Request body | **streamed** on all three client paths; `h3_upstream::StreamingRequest` sends QUIC DATA and trailers, and the buffered `send_request` remains for rules that need the whole body. A `BodyTee` retains at most `max_body_bytes` for capture while the stream itself is uncapped |
| Response body | streamed back to the h1/h2/h3 client as DATA arrives; no buffering |
| Response trailers | h3 trailers become h1 chunked trailers (h3 client: h3 trailers); a Content-Length response keeps them in the capture only |
| Capture | `protocol="h3"`, real `request_body_bytes`/`response_body_bytes`; the capture tee drops bodies over `max_body_bytes`, as elsewhere. Pushed responses are captured as child exchanges (`parent_exchange_id`, protocol `h3`, client `h3-push`) |
| Failure before HEADERS | the failed target (SVCB or Alt-Svc) is evicted; the next target is tried, then h1/h2 |
| Failure after HEADERS | error returned; the request is not replayed |
| Rule matches | only `mock`/`mock_websocket` stay local; body rewrites, pause_request/pause_response and response status/body overrides all work over h3 (buffered up to the 10 MiB override cap). WebSocket upgrades use h3 when a target is fresh (RFC 9220 extended CONNECT) and otherwise fall back to the h1 upgrade |
| Server push | captured as child exchanges (never relayed). `MAX_PUSH_ID(16)` is advertised by default; PUSH_PROMISE is validated and the pushed response is read (bounded by `max_body_bytes`) after the parent exchange, at most 16 per connection. `--h3-push off` sends no `MAX_PUSH_ID` and safely ignores promises |

The loopback benchmark origin is TCP-only, so these numbers do not include an
h3 variant; the test evidence is functional (discovery/cache/TTL, reuse,
trailers, 3 MiB streaming upload, large response, fallback, overrides,
breakpoints, 0-RTT acceptance/opt-out) rather than a throughput comparison.
Request bodies no longer add a memory cost relative to h2 on the h3 path.

## HTTP/3 client side (direct QUIC endpoint)

`--h3-listen` (default `127.0.0.1:8443`, `off` disables) starts a second,
client-facing listener on UDP. It is deliberately not part of the TCP system
proxy path: a system HTTP proxy cannot carry HTTP/3, so a client must be
configured to use `https://<addr>` directly and trust the MITM CA. The daemon
never routes h3 through `CONNECT`.

| Path | Behaviour |
|---|---|
| TLS | 1.3 only, ALPN `h3`, MITM CA leaf per SNI (bound-address fallback for IP/no-SNI clients), no client auth, 0-RTT off |
| Request target | absolute `https://host/path` or origin-form with `:authority`; `http` scheme selects a plaintext h1 upstream |
| Request body/trailers | **streamed** after a one-frame peek; bodyless requests keep the buffered path; captured only up to `max_body_bytes`, forwarded in full; trailers forwarded (h2/h3 upstreams at finish, h1 when the client used chunked framing) |
| Upstream | h1/h2 through the shared forwarder, or the pooled h3 transport when SVCB/Alt-Svc has a fresh entry; captured as `protocol=h3` when h3 carried it |
| Response | headers stream immediately, DATA is flow-controlled, h3 trailers are relayed as h3 trailers |
| Response overrides | buffered up to the existing 10 MiB cap; a larger body relays untouched (same warning as h1/h2) |
| Breakpoints | `pause_request`/`pause_response` at the h1/h2 points: CONTINUE may replace headers/body (and status for responses), ABORT answers 403/502 and is captured as `protocol=aborted`. Bodies buffered for the panel use `pause_body_limit_bytes` for both directions; capture storage stays at `max_body_bytes` |
| Rules | same matching/order as the other client paths; delay, header set/remove, redirect, HTTP mock, request-body rewrite and response status/body overrides apply |
| WebSockets | RFC 9220 extended CONNECT (`CONNECT` + `:protocol=websocket`): 200 plus `sec-websocket-protocol`, DATA relayed both ways with the normal frame capture, `mock_websocket` answers locally. Origin over h3 when SVCB/Alt-Svc is fresh, else the h1 upgrade. Plain CONNECT/other `:protocol`/`Upgrade: websocket` answer 501 |
| Not supported | downstream 0-RTT (the listener has no early-data tickets) and downstream server push (upstream pushes are captured as children, never relayed) |
| Failure | listener bind failure only warns; the TCP proxy and daemon continue |

`DaemonStatus.h3_address` reports the configured UDP endpoint (empty when
disabled) so the desktop Settings page can show it read-only.

## Configurable budgets

| Flag | Default | Meaning |
|---|---|---|
| `--max-frame-payload-bytes` | `1048576` (1 MiB) | Largest payload prefix retained per frame |
| `--max-exchange-payload-bytes` | `33554432` (32 MiB) | Payload retained per exchange, both directions |

- `0` disables payload capture: rows keep opcode/length/preview/sequence, store
  no blob, and are marked `payload_truncated` when the frame had bytes.
- Ceilings guard against typos: 64 MiB per frame, 4 GiB per exchange;
  `FrameLimits::validate` runs at daemon startup (exit with an error otherwise).
- The limits live on `CaptureBus` (`open_with_store_and_limits`,
  `frame_limits()`), so test proxies and the daemon use the same plumbing. The
  proxy only changed in four `FrameObserver::new()` → `FrameObserver::with_limits(...)`
  call sites (two in `proxy.rs`, two in `proxy/h2_server.rs`) plus the
  `record_frames` call sites that now pass `&mut`.
- Fragmented messages draw from the same budgets: the reassembled message prefix
  is capped at `--max-frame-payload-bytes`, continuations reserve and return
  their share of the exchange budget, and unused reservations are refunded.
- The binary search index is separately capped at 64 KiB per message
  (`MAX_WS_HEX_INDEX_BYTES`); the blob itself follows the budgets above.
- Live flush latency: `WS_FRAME_FLUSH_INTERVAL` is 100 ms and the frame cap is
  200 (`WS_FRAME_FLUSH_MAX`), so frames appear within ~150 ms while the socket
  stays open. Connection close flushes immediately and finalizes any partial
  fragmented message as truncated.

## Scale evidence

`tests/scale.rs` (`#[ignore]`d, run with `--ignored --nocapture`). Debug build,
macOS laptop, 50,000 exchanges × 2 headers per direction; 10,000 frame rows.

| Operation | Wall time |
|---|---|
| Insert 50k exchanges (100 × 500-row batches) | 2.9–3.1 s (~16.4–17.0k exchanges/s) |
| `session_exchanges_limited(500)` over 50k rows | 2.7–2.8 ms |
| FTS search `api.example.com`, 500 hits | 147 ms |
| Insert 10k frame metadata rows (10 × 1k batches) | 20.5–20.7 ms |

The session page is served by a new composite index on
`(session_id, started_at)`; the daemon's `GetSessionExchanges` now asks for the
newest `limit` rows instead of materialising the whole session and draining the
front. The FTS number is a worst case: all 50k rows match, so SQLite ranks and
sorts the full match set before the `LIMIT`. The asserted bounds in the test are
deliberately generous (180 s / 5 s / 15 s / 30 s) so this file is evidence, not a
gate.

## Loopback benchmark

`cargo run --release -p htk-cli -- bench …` against a local origin, capture on
(JSONL sink, 1 KiB bodies), release build on the same laptop. Two logging modes
are recorded because the CLI logs every captured exchange at INFO by default,
and that log I/O is part of the proxied path.

Default logging (`HTK_LOG` unset → `info`):

| Run | Direct p50 | Proxied p50 | Overhead p50 | Proxied p95 | Proxied p99 | Proxied req/s |
|---|---|---|---|---|---|---|
| 4k req, 32 workers, 0 ms origin delay | 0.696 ms | 1.467 ms | +111% (+0.771 ms) | 1.800 ms | 2.034 ms | 21,301 |
| 2k req, 16 workers, 20 ms origin delay | 23.713 ms | 24.850 ms | +4.8% (+1.137 ms) | 26.194 ms | 28.215 ms | 643 (direct 673) |

With per-exchange logging off (`HTK_LOG=warn`):

| Run | Direct p50 | Proxied p50 | Overhead p50 | Proxied p95 | Proxied req/s |
|---|---|---|---|---|---|
| 4k req, 32 workers, 0 ms origin delay | 0.610 ms | 1.440 ms | +136% (+0.830 ms) | 1.695 ms | 21,729 |
| 2k req, 16 workers, 20 ms origin delay | 23.942 ms | 24.764 ms | +3.4% (+0.822 ms) | 26.201 ms | 644 (direct 670) |

Three back-to-back `HTK_LOG=warn` runs at 20 ms measured +3.4%, +3.5% and
+5.1% p50 overhead, which is the noise band for this host.

Reading the numbers:

- This is a fresh run on a shared host, and it was busier than the run behind
  the previous slice (the direct 0 ms p50 moved between 0.61 and 0.70 ms while
  the proxied p99 spread widened), so the percentages are not directly
  comparable across documents. The absolute 0 ms overhead stays under one
  millisecond.
- The 0 ms run measures fixed per-exchange cost (accept, TLS-less CONNECT,
  store insert, JSONL line), so the percentage looks large while the absolute
  overhead is under a millisecond. Frame and body capture run only when those
  payloads exist; this benchmark sends no bodies, so the async body writer is
  not on its path at all.
- At a 20 ms RTT — the gate condition — p50 overhead is 3.4–5.1% across runs,
  around the ≤ 5% reminder and within run-to-run noise. Throughput is
  connection-bound (the harness opens a new TCP connection per request),
  ~20–22k req/s proxied at 0 ms and ~640 req/s at 20 ms (origin-bound),
  comfortably above the ≥ 8k req/s reminder. Neither reminder is a CI gate.
- The two logging modes bracket the real daemon: the desktop app consumes the
  gRPC stream instead of writing a log line per exchange.

## Caveats

- Frame payload bytes still have to be copied out of the relay buffer by the
  parser (unavoidable while relaying byte-for-byte); the slice removes the
  hashing/compression/SQLite work from the proxy task, not the initial copy.
- Frame batches are dropped whole when the queue is full. During an
  IO stall the store keeps the metadata rows of earlier batches only; the drop
  counter and the once-per-second warning make the loss visible.
- HTTP bodies are hashed and copied on the proxy task (the `BlobRef` needs both
  before the writer runs). Bodies are still dropped when the body queue is full
  or over 256 MiB; `dropped_bodies()` and the throttled warning make that
  visible, and the exchange keeps its real byte counters without a body ref.
- The compression policy is size-based rather than ratio-based (see above), so
  incompressible bodies above 256 B can be slightly larger on disk.
- `get_blob_range` waits for an in-flight body by blocking the calling thread
  (up to 3 s). The daemon serves it from a multi-thread runtime worker; other
  embeddings on a current-thread runtime should call it from
  `spawn_blocking`.
- Shutdown drains are best effort: a commit that exceeds 500 ms (for example a
  full disk) is abandoned rather than delaying process exit.
- HTTP/3 discovery is SVCB/HTTPS then Alt-Svc; Alt-Svc `clear` is still
  ignored (a known service is kept until `ma=` expires). Request bodies
  stream; only `mock`/`mock_websocket` stay local.
- Upstream 0-RTT is limited to bodyless GET/HEAD and can be disabled with
  `--h3-0rtt off`; the direct client listener does not accept 0-RTT.
- Server push is captured but not relayed: with `--h3-push on` (default)
  the client advertises `MAX_PUSH_ID(16)`, reads each promised push after its
  parent exchange and stores a child row (`parent_exchange_id`); with
  `--h3-push off` no `MAX_PUSH_ID` is sent and promises are safely ignored.
- WebSockets over h3 use RFC 9220 extended CONNECT on a vendored `h3` 0.0.8
  fork (`core/vendor/h3/PATCHES.md`) that also adds the client push API
  (and fixes PUSH_PROMISE double-encoding); upstream h3 WebSockets require a
  discovered target and fall back to the h1 upgrade otherwise.
