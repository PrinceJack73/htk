# Phase 0 — Discovery & spikes

**Plan B, small team (2–3 people). Timebox: 8 weeks total; spikes 2 weeks.**

Phase 0 is a gate, not a formality. Nothing in `core/` or `apps/` is production code yet — it exists to retire risk and to freeze the contracts that later phases build on.

## Definition of done

- [ ] v1 cut line signed off ([`../scope/v1-cut-line.md`](../scope/v1-cut-line.md))
- [x] ADRs 0001–0007 written (0007 proposed pending S2/S3)
- [ ] All five spikes pass (or the affected scope is explicitly cut, in writing)
- [x] Baselines recorded: throughput + overhead ([`benchmark.md`](benchmark.md)); startup/RAM/50k-row pending
- [ ] Clean-room / licensing review complete
- [ ] Repo, CI, signing pipeline and benchmark harness operational
- [x] Design direction approved ([`../design/ui-direction.md`](../design/ui-direction.md)) with one rendered screen
- [x] ADR-0001/0002/0003/0005 implemented in the S1 spike

## Spikes

| # | Spike | Timebox | Pass criteria | Status |
|---|---|---|---|---|
| S1 | Rust MITM: CA + HTTP/HTTPS interception | 3 days | `curl` HTTP and HTTPS captured end-to-end; CA generated, leaf certs per host; no panics | **PASS** — [`spike-log.md`](spike-log.md) |
| S2 | Android `VpnService` + `setHttpProxy` into Rust core | 5 days | One real app's HTTPS traffic captured on a device | **PASS (caveats + hardened)** — [`s2-android-report.md`](s2-android-report.md) |
| S3 | iOS `NEPacketTunnelProvider` + Rust (C ABI) | 5 days | One real app's HTTPS traffic captured; extension memory measured | not started |
| S4 | Flutter capture list at 50k rows | 2 days | 60 fps sustained, < 200 MB RSS growth | **PASS** — 59.98 fps, p95 8.85 ms, +5.1 MiB ([report](s4-perf-report.md)) |
| S5 | Monaco-in-WebView editor seam | 2 days | Load, edit, save a 2 MB JSON body at 60 fps; keyboard shortcuts intact | **PASS** — 2 MB loads in 407 ms, round-trip 12 ms (macOS WKWebView) |

### Kill criteria

- **S2 or S3 fails its timebox twice** → mobile drops to remote-control-only; Phase 5 becomes polish work. Recorded as ADR-0007 either way.
- **S4 fails** → capture list switches to a paged model (UI shows N requests, server paginates). Cheaper, slightly worse UX.
- **S5 fails** → editor is view-only in v1; editing ships in v1.1.

## Workstreams

### A. Product & scope (owner: PM/tech lead)

- [x] Feature inventory of the reference product (from the 1.27.4 artifact review)
- [x] Parity matrix and v1 cut line drafted
- [ ] Differentiators locked: what makes this worth switching to (target: 3, not 10)
- [ ] Pricing/licensing model decided (AGPL-compatible)
- [ ] Legal review of clean-room approach

### B. Architecture (owner: Rust lead)

- [x] ADR-0001 daemon architecture
- [x] ADR-0002 protobuf contract
- [x] ADR-0003 storage model
- [x] ADR-0005 TLS/cross-compile strategy
- [x] ADR-0004 Flutter + custom design system
- [x] ADR-0006 clean-room licensing
- [x] `htk-proto` v1 draft written and compiling (tonic/prost)
- [x] Daemon RPC slice: proxy -> CaptureBus -> gRPC -> `htk tail`
- [x] UDS transport (0600) with TCP fallback + server-side session/filter semantics
- [x] Spike hardening: chunked bodies, tolerant TLS shutdown, header redaction
- [x] HAR conformance suite: 25 fixtures, 100% pass ([`conformance.md`](conformance.md))
- [ ] Error model and versioning rules

### C. Engineering foundation (owner: platform engineer)

- [ ] Monorepo CI: `cargo fmt/clippy/test`, `flutter analyze/test`, proto lint
- [ ] Cross-compile check for `aarch64-linux-android` and `aarch64-apple-ios` (proves ADR-0005)
- [ ] macOS signing + notarization pipeline with a placeholder app
- [ ] Benchmark harness (req/s, p50/p95 overhead) wired to CI
- [ ] HAR conformance fixtures: 25 hand-written cases covering chunked, gzip, HTTP/2, redirects, WS upgrade

### D. Design (owner: designer + Flutter lead)

- [x] Design language direction (`docs/design/ui-direction.md`)
- [x] Design tokens (`docs/design/tokens.json`)
- [ ] Three key screens designed: capture list + inspector, onboarding/cert wizard, rules editor
- [ ] Component inventory mapped to `ui_kit`
- [ ] Usability test with 5 target users on the capture-list prototype
- [ ] Rendered design spike screen reviewed (not stock Material)

## Baseline targets to record (not guesses — measured)

| Metric | How |
|---|---|
| Throughput | `htk-cli bench` against local origin, 1 KB / 64 KB payloads |
| Overhead | p50/p95 compared to direct connection |
| Startup | time to first captured request |
| RAM | RSS after 10k requests |
| Frame time | Flutter timeline, 50k rows, scroll |

## Out of scope for Phase 0

Windows/Linux support, Linux packaging, plugin API, HTTP/3, gRPC, scripting. If a spike needs them, the spike is too big.
