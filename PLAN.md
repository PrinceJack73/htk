# HTK2 — Rebuild Plan

**Product:** cross-platform HTTP/TLS debugging proxy for desktop, with Android + iOS companions.
**Stack:** Rust core (`htk-core`) · headless daemon · Flutter UI (desktop + mobile) · protobuf contract · SQLite storage.
**Status:** draft v1 — planning baseline. Owner: _TBD_. Start: _TBD_.

---

## 0. Scope

### In scope for v1

| Area | v1 capability |
|---|---|
| Interception | HTTP/1.1, HTTP/2, HTTPS MITM, WebSocket, SSE, HTTP/3 |
| TLS | Local CA, per-OS trust install, client certs, upstream proxy, optional fingerprint impersonation |
| Rules | Breakpoints, rewrites, throttling, block/allow, mock responses |
| Capture | Live stream, filters, search, retention, HAR import/export, replay |
| Tooling | cURL/code snippet generation, diff, timeline/waterfall, OpenAPI import, built-in mock server |
| Extensibility | JS scripting sandbox, WASM plugins, CLI, MCP server |
| Desktop | macOS first, then Windows + Linux; adaptive UI, command palette, tray/menu |
| Mobile v1 | Pairing, cert wizard, live remote capture, filters, share HAR |
| Mobile v2 | On-device capture (Android VPNService, iOS Network Extension) |

### Out of scope for v1 (explicit)

- Root-only / Frida-based universal interception of pinned apps.
- Cloud capture storage, team collaboration, hosted mocking.
- Browser extension and Linux ARM packages (v1.1).
- Windows ARM64 (v1.2) unless demanded by beta users.

### Licensing decision (resolved for v0.2.0)

The reference product is AGPL-3.0. Reusing its code would force AGPL on HTK2; the plan is a **clean-room implementation**: behaviour specified by HAR fixtures, public docs and black-box observation, no source copied. HTK2 now ships under **AGPL-3.0-or-later** (`LICENSE`), matching `core/Cargo.toml`; the ADR-0006 provenance process and pre-release legal review still apply.

---

## 1. Architecture baseline

```
core/            Rust workspace: htk-core · htk-proto · htk-daemon · htk-mobile
apps/desktop/    Flutter (macOS / Windows / Linux)
apps/mobile/     Flutter (Android / iOS) + native service targets
packages/ui_kit  shared widgets, theme, command palette
packages/bridge  flutter_rust_bridge output + protobuf clients
```

Rules that phases depend on:

1. Proxy never runs inside the UI process. Desktop = daemon over gRPC/UDS; Android = core inside the VpnService process; iOS = core inside the Network Extension.
2. Bodies never cross the UI bridge. Blob store + `blob_id` + on-demand fetch / mmap.
3. One protobuf contract (`htk-proto`) for desktop, mobile, CLI and MCP.
4. `rustls` only (no OpenSSL) so all mobile targets cross-compile.
5. Feature flags: `desktop`, `mobile`, `headless` — one crate, no forks.

---

## 2. Quality gates (non-functional targets)

These are launch gates, measured in CI from Phase 1 onward.

| Metric | Target | Measured by |
|---|---|---|
| Proxy throughput | ≥ 8k req/s sustained (1 KB payloads) | cargo bench harness |
| Proxy overhead | ≤ 5% p50 at ≥ 20 ms RTT, ≤ 1 ms absolute at loopback | `htk bench` (`docs/phase-0/benchmark.md`) |
| Startup (desktop) | ≤ 1.5 s cold, ≤ 700 ms warm | instrumented run |
| Installer size | ≤ 90 MB desktop incl. core | CI artifact |
| Idle RAM (desktop) | ≤ 250 MB with 10k captured requests | memory profile |
| Capture list | 60 fps at 50k rows (measured 59.98 fps, p95 8.85 ms, M4 profile) | Flutter perf test |
| Long capture | 1 GB / 24 h soak without leak | soak job |
| Crash-free sessions | ≥ 99.5% beta | telemetry (opt-in) |
| iOS extension memory | within Apple budget at all times | Instruments |
| Test coverage | ≥ 80% core logic; HAR conformance 100% pass | CI |

---

## 3. Team model

**Plan A — full team (baseline)**

| Role | FTE | Focus |
|---|---|---|
| Rust engineer ×2 | 2.0 | proxy, TLS, storage, mobile core |
| Flutter engineer ×2 | 2.0 | desktop UI, mobile UI, design system |
| Platform/mobile engineer ×1 | 1.0 | Android VpnService, iOS extension, cert/proxy install |
| QA / release engineer ×1 | 1.0 | conformance, device farm, CI/CD, signing |
| Product designer | 0.5 | UX, design system, UX research |
| PM / tech lead | 0.5 | scope, ADRs, reviews |

Cadence: 2-week sprints, demo every sprint, monthly milestone review, ADRs for irreversible decisions.

**Plan B — small team (2–3 people):** see §7.

---

## 4. Phases

Each phase has a hard **exit gate**. A phase cannot close with open gate items; they either ship or are explicitly descoped in the phase log.

### Phase 0 — Discovery & spikes (3–4 weeks)

**Goal:** prove the three riskiest bets before committing the architecture.

Deliverables:
- Requirements baseline: feature parity matrix vs reference product, differentiator list, v1 cut line.
- ADRs: daemon vs in-process, protobuf contract shape, blob/storage model, licensing/clean-room.
- Spikes (timeboxed, throwaway code allowed):
  1. Rust MITM proxy intercepting real HTTPS on macOS.
  2. Android `VpnService` + `setHttpProxy` + local Rust proxy on one app.
  3. iOS `NEPacketTunnelProvider` + Rust (C ABI) on one app, memory budget measured.
  4. Flutter virtualized capture list at 50k rows @ 60 fps.
  5. Monaco-in-WebView editor seam on desktop.
- Monorepo scaffold, CI skeleton (cargo + flutter), signing/notarization pipeline, benchmark harness, HAR conformance fixtures (≥ 200).
- Telemetry design (opt-in, crash-only by default) + privacy review.

**Exit gate:** all five spikes pass; baselines recorded for throughput/RAM/startup; legal sign-off on clean-room.
**Kill criteria:** if spike 2 or 3 cannot intercept a real HTTPS app in a week, mobile scope drops to remote-control-only and Phase 5 is replaced by polish work.
**Staffing:** 3 engineers + designer (part-time).

---

### Phase 1 — Core foundation (6–8 weeks)

**Goal:** a headless proxy that is trustworthy, fast and testable.

Deliverables:
- `htk-proto` v1 frozen: capture stream, blob store, control RPCs, pairing/auth, error model, versioning.
- Rust core: HTTP/1.1 + HTTP/2, TLS MITM, CA generation, passthrough/block, WebSocket upgrade.
- Platform glue: macOS system proxy + cert trust, Windows/Linux equivalents (may land in Phase 6, scaffolded here).
- Storage: SQLite WAL, content-addressed blob store (zstd), retention/TTL, FTS5 index, schema migrations.
- Daemon: config, lifecycle, bearer auth, UDS/TCP gRPC, structured logs (tracing), CLI skeleton, crash-safe shutdown.
- Test suites: HAR conformance harness, unit/integration, basic fuzz targets (`cargo-fuzz` on parsers).
- Benchmark rig wired into CI (fail on regression > 10%).

**Exit gate:** Chrome/Safari/curl traffic captured end-to-end on macOS; ≥ 5k req/s; overhead ≤ 10% (target 5% at Phase 6); 100% HAR fixture pass; zero unhandled panics in 1 h soak.
**Staffing:** 2 Rust + 1 QA + 1 Flutter (starts shell).

---

### Phase 2 — Desktop UI v1 (8–10 weeks, overlaps Phase 1 tail)

**Goal:** a UI that already feels better than the reference product.

Deliverables:
- Flutter shell: adaptive layout, native menus, tray, multi-window, shortcuts, command palette, themes.
- Capture list: virtualized grid, live follow, filters (host/method/status/type), saved filters, FTS search.
- Inspector: headers, bodies (JSON/XML/HTML/text/binary), Monaco editor pane, raw view, body diff, timing/waterfall, replay, copy-as-cURL.
- Onboarding: cert install wizard with per-OS status, proxy toggle, "first request captured" moment.
- Basic rules UI: block/rewrite list, enable/disable, test against a request.
- Design system v1 in `ui_kit` (tokens, tables, panes, empty/error states).
- Accessibility pass: keyboard-only navigation, screen-reader labels, high contrast.

**Exit gate:** internal dogfood on real debugging tasks; 60 fps @ 50k rows; crash-free ≥ 99% in dogfood; no blocking a11y issues; startup ≤ 2 s.
**Staffing:** 2 Flutter + designer + 1 Rust (API support).

---

### Phase 3 — Core breadth (8–10 weeks, parallel with Phase 2)

**Goal:** feature parity with the v1 cut line.

Deliverables:
- HTTP/3 (`quinn`), gRPC (unary + streaming), SSE, WebSocket frame-level UI plumbing.
- Interception depth: breakpoints (request/response edit), throttling profiles, upstream proxy chains, client certificates, TLS fingerprint impersonation (desktop only, feature-flagged).
- Mock server + OpenAPI import; response templating.
- Scripting sandbox (`rquickjs`) with editor support + sample library; WASM plugin API v1 (Extism).
- HAR import/export (round-trip fidelity), OpenAPI/Swagger export, code snippets (multi-language).
- Advanced UI: rule builder, breakpoint queue, plugin manager, session save/restore.

**Exit gate:** parity matrix ≥ 90% of v1 cut line; p95 overhead ≤ 5%; plugin and script sandbox escape review passed; 1 GB capture opens in < 3 s.
**Staffing:** 2 Rust + 2 Flutter + QA.

---

### Phase 4 — Mobile companion v1 (remote) (6–8 weeks)

**Goal:** ship a store-ready mobile app that makes desktop capture feel native on the phone.

Deliverables:
- Flutter mobile app: QR + LAN pairing, secure token storage, connection health, reconnect.
- Cert wizard per platform (profile/CA install, verification step with real request).
- Live capture view over the daemon: filters, search, inspect, pause/record, share HAR, deep links.
- Desktop↔mobile channel hardening: pinned TLS, per-device tokens, revoke.
- Store prep: Play internal testing, TestFlight; privacy manifests; VPN/network disclosures planned.

**Exit gate:** capture toggled from phone, live view at 10k rows without jank, pairing in < 15 s, TestFlight + Play internal builds live, threat model review passed.
**Staffing:** 2 Flutter + 1 platform + QA.

---

### Phase 5 — Mobile on-device capture (8–12 weeks, highest risk)

**Goal:** capture without a desktop, as far as the OS allows.

Deliverables:
- Android: foreground `VpnService`, `setHttpProxy` routing into the Rust core, per-app include/exclude, notification controls, battery budget, JNI bridge.
- Android CA UX: install intent, trust verification, clear explanation of the API 24+ user-CA caveat and pinned apps.
- iOS: `NEPacketTunnelProvider` target (Swift) + Rust via C ABI, App Group IPC, entitlement setup, profile install flow, streaming without local indexing.
- Memory discipline: metadata-only in extension, spill to shared container, watchdog-safe suspend/resume.
- Store compliance: Play VPN declaration + core-function justification; App Store review package (notes, demo video, entitlement rationale); internal-distribution fallback prepared.

**Exit gate:** HTTPS intercepted in 3 real apps per platform; extension memory within budget for 10 min continuous capture; no watchdog kills; store submissions accepted (or documented rejection + internal distribution path).
**Kill criteria:** if store acceptance fails twice, ship on-device capture as an opt-in "developer build" and keep remote mode as the store product.
**Staffing:** 1 platform + 1 Rust + 1 Flutter + QA.

---

### Phase 6 — Parity, performance & hardening (6–8 weeks)

**Goal:** production quality on every target.

Deliverables:
- Windows desktop (cert store, system proxy, WebView2), Linux desktop (NSS trust, GNOME/KDE proxy), ARM64 Linux optional.
- Performance: 8k+ req/s, 24 h soak, 1 GB session, memory ceilings, startup budget; regression gates in CI.
- Security: threat model, fuzz parsers (HTTP/1, HTTP/2, HTTP/3, HAR, protobuf), dependency audit, secrets handling, signed updates, sandbox review of scripting/plugins.
- Reliability: crash reporting, auto-recovery, daemon watchdog, log rotation, diagnostics bundle.
- Accessibility + localization (i18n framework from Phase 2, first locales).
- Docs: user guide, CLI reference, plugin/scripting API, troubleshooting, architecture overview.

**Exit gate:** all §2 gates green on macOS/Windows/Linux; security review signed off; installers signed + notarized; docs complete for v1 features.
**Staffing:** 2 Rust + 1 Flutter + 1 platform + QA.

---

### Phase 7 — Beta, launch & post-launch (6–8 weeks)

**Goal:** de-risk the launch, then launch.

Deliverables:
- Private beta (target 50–100 users) with opt-in telemetry, weekly triage, NPS + task success research.
- Migration aids: HAR import, proxy config import, "coming from X" guide.
- Pricing/licensing decision executed (AGPL-compatible model), EULA, privacy policy, DPA if needed.
- Release engineering: staged rollout, rollback plan, version channels (stable/beta), update feed.
- Launch assets: site, docs, demos, 3 showcase case studies, support runbook.
- Post-launch: 2-week stabilization window, hotfix SLA, roadmap refresh.

**Exit gate:** crash-free ≥ 99.5%, no P0/P1 open, support runbook rehearsed, rollback tested, GA desktop + mobile store rollout approved.
**Staffing:** full team.

---

## 5. Timeline (Plan A)

Assumes kickoff at W0, 6 FTE + designer/PM part-time. Phases overlap as noted.

| Week | Milestone |
|---|---|
| W0–W4 | **M0** Phase 0 complete — spikes green, ADRs signed, contract drafted |
| W5–W12 | **M1** headless proxy v1 (Phase 1) |
| W9–W18 | **M2** desktop UI v1 (Phase 2) — first internal dogfood |
| W13–W22 | **M3** feature parity v1 cut line (Phase 3) |
| W15–W22 | **M4** mobile companion remote v1 (Phase 4) — TestFlight + Play internal |
| W21–W32 | **M5** on-device capture (Phase 5) |
| W27–W34 | **M6** parity + hardening (Phase 6) — release candidates |
| W31–W38 | **M7** private beta |
| W39–W40 | **M8** GA launch (desktop) + mobile store rollout |
| W41–W42 | stabilization + hotfix window |

**Elapsed:** ~10 months. **Effort:** ~60–65 person-months (≈5 person-years).

Slack is deliberate: Phase 5 is the schedule risk; W32–W34 is the buffer that absorbs it, and Phase 6 can absorb an extra 4 weeks by cutting Linux to v1.1.

## 6. Risk register

| Risk | Impact | Likelihood | Mitigation |
|---|---|---|---|
| iOS extension entitlements/review | Blocks on-device iOS capture | High | Spike in P0; internal distribution fallback; remote mode always ships |
| Android VPN/Play policy | Store rejection | Medium | Declaration + core-function policy review early; internal track fallback |
| TLS fingerprinting / pinned apps | Feature gaps vs expectations | High | Feature-flag impersonation; document limits honestly; Frida/root deferred |
| Rust learning curve / two-language velocity | Slower sprints | Medium | Pairing, ADRs, small bridge surface, UI-only work parallelised in Flutter |
| Cross-compilation instability (mobile targets) | CI churn | Medium | `rustls` only, pinned toolchains, prebuilt xcframework/ndk artifacts cached |
| Scope creep from "more features" | Launch slip | High | Cut line frozen at M0; changes require swap, not addition |
| Clean-room licensing challenge | Legal exposure | Low | Fixture-driven spec, no source access, documented provenance, legal review |
| Performance at 1 GB captures | UX regressions | Medium | Blob store + lazy decode from day one; soak gates from P1 |

## 7. Plan B — small team (2–3 people)

Sequential, desktop-first, mobile remote-only:

| Stage | Duration | Content |
|---|---|---|
| 1 | 8 weeks | Spikes + Rust proxy core (HTTP/1.1, HTTP/2, TLS, storage, CLI) |
| 2 | 10 weeks | Flutter desktop UI v1 |
| 3 | 8 weeks | Rules, mock server, HAR, scripting |
| 4 | 8 weeks | Hardening, macOS + Windows, beta, GA desktop |
| 5 | 8 weeks | Mobile companion remote-only |
| 6 | optional | On-device capture after product-market signal |

**Elapsed:** ~18–20 months solo-friendly; 14–16 months with three people.
Scope cuts: no HTTP/3 in v1, no iOS on-device capture until post-GA, Linux deferred.

---

## 8. Cross-cutting tracks

**CI/CD**
- `core`: build/test/clippy/fuzz-smoke/bench on every PR; nightly soak and cross-compile for all 5 targets.
- `apps`: Flutter analyze/test/golden, integration tests on macOS runners; Android emulator + iOS simulator jobs.
- Release: signed + notarized desktop installers per OS; Play/TestFlight pipelines; versioned protobuf compatibility check.

**QA**
- HAR conformance suite is the source of truth (grows every bug report).
- Device matrix: macOS 13/14/15 (arm64+x64), Windows 10/11, Ubuntu 22/24, Android 10–16, iOS 17–19.
- Per-phase regression suite + performance gates.

**Docs & DX**
- ADRs in `docs/adr/`, proto docs generated, CLI `--help` snapshots, plugin SDK examples, migration guide.

**Security**
- Threat model at P1, updated per phase; fuzzing from P1; dependency and supply-chain audit at P6; signed releases.

---

## 9. Definition of Done (per phase)

- Exit gate green and recorded in the phase log.
- Docs updated (user + architecture + changelog).
- Telemetry/error paths verified.
- No P0/P1 defects; known issues listed with owners.
- Demo recorded for stakeholders.
- ADRs written for any irreversible decision made during the phase.

---

## 10. Immediate next actions

1. Confirm Plan A vs Plan B and team availability.
2. Book Phase 0 spikes (5 × ~3 days) and assign owners.
3. Draft `htk-proto` v1 (capture stream + blobs + control + pairing).
4. Commission legal review of the clean-room approach.
5. Freeze the v1 cut line (parity matrix) — this is the scope contract for every later phase.
