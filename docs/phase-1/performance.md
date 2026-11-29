# Phase 1 performance — async frame capture, budgets, scale evidence

Companion to `batching.md` (exchange batching). This note covers WebSocket frame
capture, the configurable payload budgets, and the scale/benchmark numbers used
as evidence for the Phase 1 performance slice.

## Async frame capture

Before this slice, every WebSocket flush (about twice a second, or every 200
frames) called `CaptureBus::record_frames` on the proxy task. That function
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

## Scale evidence

`tests/scale.rs` (`#[ignore]`d, run with `--ignored --nocapture`). Debug build,
macOS laptop, 50,000 exchanges × 2 headers per direction; 10,000 frame rows.

| Operation | Wall time |
|---|---|
| Insert 50k exchanges (100 × 500-row batches) | 2.7–2.9 s (~17–18.5k exchanges/s) |
| `session_exchanges_limited(500)` over 50k rows | 2.8 ms |
| FTS search `api.example.com`, 500 hits | 140–146 ms |
| Insert 10k frame metadata rows (10 × 1k batches) | 19.7–20.0 ms |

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
| 4k req, 32 workers, 0 ms origin delay | 0.650 ms | 1.450 ms | +123% (+0.800 ms) | 1.654 ms | 1.765 ms | 21,813 |
| 2k req, 16 workers, 20 ms origin delay | 23.948 ms | 25.213 ms | +5.3% (+1.265 ms) | 26.693 ms | 31.792 ms | 634 (direct 670) |

With per-exchange logging off (`HTK_LOG=warn`):

| Run | Direct p50 | Proxied p50 | Overhead p50 | Proxied p95 | Proxied req/s |
|---|---|---|---|---|---|
| 4k req, 32 workers, 0 ms origin delay | 0.732 ms | 1.392 ms | +90% (+0.659 ms) | 1.643 ms | 22,530 |
| 2k req, 16 workers, 20 ms origin delay | 23.798 ms | 24.730 ms | +3.9% (+0.931 ms) | 26.488 ms | 646 (direct 668) |

Reading the numbers:

- The 0 ms run measures fixed per-exchange cost (accept, TLS-less CONNECT,
  store insert, JSONL line), so the percentage looks large while the absolute
  overhead is under a millisecond. This was true before the frame work; frame
  capture only runs for WebSocket exchanges and does not appear here.
- At a 20 ms RTT — the gate condition — p50 overhead is 3.9–5.3%, around the
  ≤ 5% reminder and within run-to-run noise. Throughput is connection-bound
  (the harness opens a new TCP connection per request), 21.8–22.5k req/s
  proxied against ~39–46k req/s direct, comfortably above the ≥ 8k req/s
  reminder. Neither reminder is a CI gate.
- The two logging modes bracket the real daemon: the desktop app consumes the
  gRPC stream instead of writing a log line per exchange.

## Caveats

- Frame payload bytes still have to be copied out of the relay buffer by the
  parser (unavoidable while relaying byte-for-byte); the slice removes the
  hashing/compression/SQLite work from the proxy task, not the initial copy.
- Frame batches are dropped whole when the queue is full. During an
  IO stall the store keeps the metadata rows of earlier batches only; the drop
  counter and the once-per-second warning make the loss visible.
- `put_body` for HTTP exchange bodies is still synchronous on the request path
  (unchanged here; listed under “Next” in the phase README).
- Shutdown drains are best effort: a frame commit that exceeds 500 ms (for
  example a full disk) is abandoned rather than delaying process exit.
