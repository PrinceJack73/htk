# S1d — Capture batching

**Date:** 2026-11-28 · macOS 27.0.1 arm64 · Apple M4 · release build (`cargo build --release`) · `HTK_LOG=error`

Moves the JSONL sink and the SQLite insert off the request path. `CaptureBus`'s
public surface is unchanged for the proxy/daemon (`record`, sessions, blobs,
subscriptions); `flush`, `flush_blocking` and `dropped` are new. HTTP body
blobs joined the same pattern later (`put_body` → body writer; see
`performance.md`).

## Problem

`CaptureBus::record` used to serialise the exchange, take a global
`Mutex<File>`, write and flush a JSONL line, then run a synchronous SQLite
insert — all on the exchange's task. Phase 0 measured a p99 tail of 5.46 ms at
c32 on loopback (`docs/phase-0/benchmark.md`), with throughput around
21.5k req/s.

## Design

| Concern | Behaviour |
|---|---|
| Queue | bounded `tokio::sync::mpsc`, capacity 8192 |
| Batch trigger | 256 events, or 50 ms after the first event in the batch |
| JSONL | one `String` per batch, one `write_all` + one `flush` |
| SQLite | one transaction per batch (`Store::insert_batch`), per-session counters aggregated and updated in the same transaction |
| I/O placement | file/SQLite work runs in `tokio::task::spawn_blocking`, so no async worker is blocked |
| Queue full | `try_send` drops the event, increments an `AtomicU64`, warns at most once per second; never blocks or panics |
| Writer gone | same drop path, counted; `flush` returns instead of hanging |
| `flush().await` | enqueues a FIFO `Flush` command; the writer commits everything ahead of it to both sinks, then acknowledges |
| `flush_blocking(timeout)` | same, for shutdown paths; returns `false` on timeout |
| Last handle dropped | best-effort 500 ms blocking flush, skipped inside a current-thread runtime (blocking there would starve the writer) |
| No Tokio runtime at `open` | synchronous writes (fallback for non-async embedding); `flush` is a no-op |
| Live subscribers | still receive every event, including ones dropped from durable capture |

`Store::insert` now delegates to `insert_batch(&[exchange])`, so existing tests
and callers keep the same semantics.

Session accuracy: counters can trail the request path by up to one batch
(50 ms). `stop_session()` flushes first on multi-thread runtimes so `htk stop`
reports final counts.

Crash safety: each batch is flushed to the OS when committed, so an abrupt exit
loses at most the in-flight batch (≤ 50 ms / 256 events). A graceful drop of
the last handle flushes the queue. `main.rs`/`daemon.rs` still have no signal
handler, so SIGINT/SIGTERM (default termination) cannot run that drop; adding
one is a follow-up.

## Companion writers (frames and HTTP bodies)

The same lifecycle pattern covers the other two payload stores. All three
writers are drained by `flush` / `flush_blocking` and by the last handle's
500 ms best-effort `Drop`.

| Concern | WebSocket frames | HTTP bodies |
|---|---|---|
| Caller work | move the flush-window batch into the queue | SHA-256 + size, best-effort store dedupe, in-flight dedupe, one copy |
| Queue | 512 batches (one batch = ≤ 200 frames of one exchange) | 64 bodies and 256 MiB uncompressed |
| Batching | up to 32 batches per commit | up to 16 bodies per commit |
| Queue full | batch dropped, `dropped_frames()`, once-per-second warning | body dropped, `dropped_bodies()`, once-per-second warning; byte counters stay accurate |
| Dedupe | content-addressed by the store, per frame payload | caller in-flight set + `Store::try_blob_ref`, repeated by the writer |
| Ordering | per exchange, enqueue order | none required (content-addressed, idempotent) |
| Reader | metadata rows only | `get_blob_range` waits up to 3 s for an in-flight body, then retries once |

Body compression is policy-driven rather than ratio-driven (the ref must name it
before the write): raw below 256 B, zstd at or above. See `performance.md` for
the queue/compression rationale and the caller-latency measurements.

## Tests

```sh
cd core
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --all -- --check
```

- `store::tests::inserts_batches_with_counters` — 50 rows and counter totals in
  one call.
- `store::tests::empty_batch_is_a_noop`.
- `capture::tests::flush_drains_jsonl_and_store` — 300 exchanges through
  `record`, `flush()`, then 300 JSONL lines, 300 SQLite rows and session
  counters of 300.
- `capture::tests::full_queue_drops_instead_of_blocking` — 30 events into an
  8-slot queue: 22 counted drops, 8 lines after flush, no blocking.
- `capture::tests::closed_writer_drops_instead_of_panicking` — aborted writer:
  drops counted, `flush()` returns.
- `capture::tests::put_body_returns_before_the_file_exists_then_drains` — the
  ref is returned before the blob file exists, both compression policies, then
  `flush()` makes both readable.
- `capture::tests::duplicate_bodies_are_enqueued_once` — a one-slot queue still
  accepts the duplicate ref without enqueueing it, then sheds a distinct body.
- `capture::tests::full_body_queue_drops_capture_without_blocking` and
  `body_byte_budget_sheds_oversized_capture` — count and byte caps drop, count
  `dropped_bodies()`, and still drain what was accepted.
- `capture::tests::reader_waits_for_an_inflight_body` — a reader on another
  thread observes the blob once the writer lands it.
- `capture::tests::dropping_the_bus_drains_pending_bodies`.
- Existing 16 unit tests remain green; the body writer adds six capture tests
  (async return, dedupe, count/byte shedding, in-flight read, shutdown drain) and
  the proxy paths add two integration tests (immediate blob fetch, h2
  `Content-Length` + trailers to an h1 origin). The 25-fixture HAR conformance
  suite passes and completes in ~1.8 s with its 20 ms JSONL polling, far inside
  the ~2 s budget.

## Measurements

### Host caveat (read this first)

The benchmark host was shared and noisy during this work: load average 3–11,
an Android emulator at 100–200% CPU and another agent building. The **direct**
path itself ran at p50 0.73 ms (c16) / 1.46–1.49 ms (c32) against 0.304 ms /
0.615 ms in `docs/phase-0/benchmark.md`, i.e. the whole machine was roughly
2× slower than the Phase 0 run. Periodic 200–500 ms host stalls also hit both
direct and proxied paths. Absolute numbers are therefore **not comparable to
the Phase 0 document**; only the interleaved A/B below is used for conclusions.

### End-to-end `htk bench`

Exact command (run once per binary and configuration):

```sh
HTK_LOG=error ./target/release/htk bench --requests 2000 --concurrency 16 --payload-bytes 1024
HTK_LOG=error ./target/release/htk bench --requests 3000 --concurrency 32 --payload-bytes 1024
```

"Before" is HEAD (`333e31e`) built into a separate binary; "after" is this
working tree. Five rounds per binary/configuration were interleaved
(baseline → batched → baseline → batched …) and medians are shown. Runs where
either path showed a p99 > 20 ms host stall were excluded from that
configuration's columns; `n` is the number of runs kept.

| Config | Build | n | p50 | p95 | p99 | req/s |
|---|---|---|---|---|---|---|
| 1 KB, c16, 2000 | before | 5 | 1.336 ms | 1.693 ms | 1.937 ms | 11,722 |
| | after | 4 | 1.323 ms | 1.721 ms | 2.005 ms | 11,696 |
| 1 KB, c32, 3000 | before | 3 | 2.640 ms | 3.472 ms | 4.077 ms | 11,904 |
| | after | 2 | 2.614 ms | 3.157 ms | 3.795 ms | 12,110 |

Raw proxied p99 values confirm the host noise: c16 before
`[1.82, 1.91, 1.94, 2.08, 2.65]`, c16 after
`[1.93, 1.88, 2.50, 232.05, 2.08]`; c32 before
`[3.75, 4.08, 4.18, 4.19, 4.33]`, c32 after
`[3.47, 33.45, 4.12, 492.82, 232.06]`.

For reference, the documented Phase 0 proxied numbers were:

| Config | p50 | p95 | p99 | req/s |
|---|---|---|---|---|
| 1 KB, c16 | 0.663 ms | 0.836 ms | 0.976 ms | 23,325 |
| 1 KB, c32 | 1.355 ms | 2.113 ms | 5.460 ms | 21,518 |

**Reading:** p50 is unchanged (±1%), and throughput is unchanged within noise
(±2% in the interleaved runs). The c32 p95/p99 point in the right direction but
the spread is larger than the effect. The capture file lives on local APFS, not
tmpfs, but a page-cache `write(2)` per record is only a few microseconds next
to 1.3–2.6 ms of connection setup, so at these configs the old sink was not the
dominant tail on this host. The 5.46 ms Phase 0 tail was not reproduced here
(before p99 ≈ 4.1 ms), so there was less tail to remove.

### `record()` latency, isolated

The end-to-end harness also pays TCP setup, origin latency and scheduler noise.
To measure only what this slice changes, a temporary harness called
`CaptureBus::record` from 32 concurrent OS threads and recorded per-call
latency (5 runs each, medians; harness deleted afterwards).

JSONL only (32 × 1,000 records):

| Build | p50 | p95 | p99 | max |
|---|---|---|---|---|
| before | 6.54 µs | 436 µs | 4,216 µs | 35–46 ms |
| after | 1.58 µs | 4.83 µs | 22.5 µs | 1.9–6.8 ms |

With the SQLite store enabled (32 × 500 records):

| Build | p50 | p95 | p99 | max |
|---|---|---|---|---|
| before | 1,226 µs | 5,141 µs | 8,355 µs | 15–37 ms |
| after | 1.92 µs | 4.88 µs | 14.3 µs | 2.9–12 ms |

This is the actual goal: the synchronous SQLite insert and the JSONL lock/flush
are gone from the request path. The batched run enqueues 16,000 events in about
10 ms, which exceeds the writer's drain rate; the queue therefore sheds some
events (by design) while keeping `record` fast. The 12 ms max is host
scheduling, not capture.

## Trade-offs and follow-ups

- `record` now clones the `Exchange` once more (one copy for the queue, one for
  the broadcast subscribers). It is allocation cost on the request path, but
  sub-microsecond on the measured p50.
- The single writer serialises total capture throughput. Sustained input above
  the writer's drain rate is shed at the queue (counted, logged) rather than
  exerting backpressure — the intended policy for a debugging proxy.
- HTTP body writes use a separate body writer (see above): the proxy task only
  hashes, dedupes and copies. A full body queue drops the capture, counted and
  logged; the exchange keeps its real byte length. Handing a body to the writer
  is best-effort only — the writer still owns the file and row.
- WebSocket frame payloads use the frame writer described in
  `performance.md`.
- Compression for HTTP bodies is chosen by size before the write, so the ref
  and the stored row always agree; the trade-off is that incompressible bodies
  above 256 B do not fall back to raw.
- `get_blob_range` blocks its thread for up to 3 s when a body is in flight. The
  daemon is multi-threaded, but an embedding on a current-thread runtime should
  call it from `spawn_blocking`.
- Session counters can lag by up to 50 ms; `stop_session` flushes to avoid a
  stale `htk stop`, but `htk sessions` while recording can trail.
- The daemon now selects on SIGINT/SIGTERM and drains both writers (≤ 500 ms,
  best effort) before returning. Other embeddings still rely on the writer
  handle's `Drop` flush or per-batch flush (≤ 50 ms at risk).
- The benchmark numbers above need a rerun on an idle host (or CI runner) to
  compare honestly with `docs/phase-0/benchmark.md`; that document was not
  modified.
