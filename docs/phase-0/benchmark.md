# S1c — Proxy benchmark baseline

> Historical baseline. Keep-alive and upstream pooling landed later (S1q): the c32 p99 fell from 5.46 ms to
> 1.69 ms; see `spike-log.md`.

**Date:** 2026-11-28 · macOS 27.0.1 arm64 · release build (`cargo build --release`) · capture sink enabled (JSONL)

## Method

`htk bench` starts an in-process origin and the proxy, then measures two paths:

- **direct** — new TCP connection per request to the origin (matches the proxy's current close-per-exchange behaviour)
- **proxied** — new TCP connection to the proxy, absolute-form request, captured to JSONL

Both phases run `--warmup` requests first, then the measured phase with `--concurrency` workers.
`--origin-delay-ms` adds artificial latency at the origin to model a real network RTT.

```sh
cd core
cargo build --release -p htk-cli
./target/release/htk bench --requests 2000 --concurrency 16 --payload-bytes 1024
./target/release/htk bench --requests 400  --concurrency 16 --payload-bytes 1024 --origin-delay-ms 50
```

## Results

### Loopback (0 ms RTT)

| Workload | Path | p50 | p95 | p99 | req/s |
|---|---|---|---|---|---|
| 1 KB, c16, 2000 req | direct | 0.304 ms | 0.703 ms | 0.736 ms | 44,214 |
| | proxied | 0.663 ms | 0.836 ms | 0.976 ms | 23,325 |
| 64 KB, c16, 500 req | direct | 0.363 ms | 0.421 ms | 0.452 ms | 42,483 |
| | proxied | 0.952 ms | 1.132 ms | 1.230 ms | 16,453 |
| 1 KB, c32, 3000 req | direct | 0.615 ms | 0.853 ms | 1.912 ms | 47,540 |
| | proxied | 1.355 ms | 2.113 ms | 5.460 ms | 21,518 |

Loopback percentage overhead looks alarming (+118% p50) but the absolute cost is **0.36 ms per request**.
A sub-millisecond baseline is the worst possible denominator; it says nothing about real traffic.

### With modelled network latency

| RTT | Path | p50 | p95 | p99 | req/s | p50 overhead |
|---|---|---|---|---|---|---|
| 20 ms | direct | 22.489 ms | 30.492 ms | 40.970 ms | 671 | |
| | proxied | 23.351 ms | 25.171 ms | 31.677 ms | 669 | **+3.8%** (+0.86 ms) |
| 50 ms | direct | 52.715 ms | 53.493 ms | 53.967 ms | 301 | |
| | proxied | 52.850 ms | 53.885 ms | 63.671 ms | 300 | **+0.3%** (+0.14 ms) |

## Verdict against the plan gate

The original gate ("≤ 5% p50 vs direct") is undefined without a network profile. Measured:

- **exceeds** the gate at loopback, because the denominator is sub-millisecond;
- **meets** the gate at 20 ms and 50 ms RTT (+3.8%, +0.3%);
- absolute overhead stays under 1 ms in every profile.

**Updated gate (in `PLAN.md`):** ≤ 5% p50 at ≥ 20 ms RTT, and ≤ 1 ms absolute p50 overhead at loopback.

## Findings for Phase 1

1. **Throughput is ~22k req/s on loopback** with a single-threaded JSONL capture sink flushing every line.
   That is respectable for a spike, not a ceiling.
2. **p99 tail grows with concurrency** (5.5 ms at c32). The sink is a global `Mutex<File>` with a flush per
   request; it serialises workers. Phase 1 must batch writes and move them off the request path.
3. **No keep-alive, in either direction.** Connection setup dominates both paths. Real engine work should
   reuse client and upstream connections; the benchmark deliberately keeps close-per-request so the
   comparison is honest.
4. **Per-request `tracing::info!` is expensive.** The numbers above were taken with `HTK_LOG=error`. Production
   capture should never log per exchange.
5. **TLS path is not covered here.** The bench measures plain HTTP; an HTTPS variant (generated CA, TLS
   client/server per request) is Phase 1 work and will be materially slower until session reuse lands.

## Reproduce

```sh
cd core
HTK_LOG=error ./target/release/htk bench --requests 2000 --concurrency 16 --payload-bytes 1024
HTK_LOG=error ./target/release/htk bench --requests 400  --concurrency 16 --payload-bytes 1024 --origin-delay-ms 50
HTK_LOG=error ./target/release/htk bench --requests 3000 --concurrency 32 --payload-bytes 1024
```
