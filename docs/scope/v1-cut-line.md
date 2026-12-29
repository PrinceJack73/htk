# v1 cut line

Plan B scope. Anything not listed as **Ship** is out of v1, regardless of how easy it looks. Changes require swapping something out, not adding.

Reference baseline: HTTP Toolkit 1.27.4 (Electron + Node + React) — inspected during Phase 0.

## Parity matrix

| Capability | Reference | HTK2 v1 | Notes |
|---|---|---|---|
| HTTP/1.1 interception | ✅ | **Ship** | |
| HTTP/2 interception | ✅ | **Ship** | |
| HTTPS MITM + local CA | ✅ | **Ship** | macOS + Windows + Linux trust install |
| System proxy configuration | ✅ | **Ship** | macOS `networksetup`, Windows registry, GNOME/KDE |
| HTTP/3 (QUIC) | ✅ | **Defer to v1.1** | Rust `quinn`; needs UDP interception UX |
| WebSocket | ✅ | **Ship** (inspect + frames) | Frame-level editing deferred |
| SSE | ✅ | **Ship** (inspect/stream) | |
| gRPC | ✅ | **Defer to v1.1** | Unary first, then streaming |
| Breakpoints (edit in flight) | ✅ | **Ship** | Request + response |
| Rewrite rules | ✅ | **Ship** | Header/body/status, regex + JSON path |
| Throttling profiles | ✅ | **Ship** | |
| Mock server | ✅ | **Ship** | Static + templated responses |
| OpenAPI import | ✅ | **Ship** (import only) | Export in v1.1 |
| HAR import/export | ✅ | **Ship** | Round-trip fidelity is a test gate |
| Replay / repeat request | ✅ | **Ship** | |
| Code snippet generation | ✅ | **Ship** | 8 languages via a Rust generator |
| Scripting (JS sandbox) | ✅ | **Ship** | `rquickjs`, per-request hooks |
| WASM plugins | ❌ (their model differs) | **Defer to v1.1** | Differentiator later |
| CLI | ✅ | **Ship** | Core commands only |
| MCP server for agents | ✅ | **Ship** | Cheap, high leverage, differentiator |
| Remote device (ADB/Android proxy) | ✅ | **Ship** (emulators, rooted phones) | Desktop adds a system certificate over adb; the companion covers normal phones |
| Cert pinning bypass (Frida/root) | ✅ | **Cut** | Not in v1; document limitation |
| Desktop platforms | macOS/Win/Linux | **Ship:** macOS, Windows. **v1.1:** Linux | Plan B risk control |
| Mobile companion (remote) | ❌ | **Ship** (Stage 5) | Differentiator |
| Mobile on-device capture | ✅ (Android app) | **v2** | After desktop GA + signal |

## Differentiators (why switch)

Locked to three, each measurable:

1. **Speed to insight** — capture list renders 50k rows at 60 fps; search returns in < 100 ms; session opens in < 3 s.
2. **One capture, every screen** — desktop and phone show the same live session, same filters, same rules.
3. **Scriptable and agent-native** — first-class JS hooks and an MCP server, not an afterthought.

Anything that does not serve one of these is scope creep in v1.

## Explicit non-goals

- Collaboration, shared sessions, team workspaces.
- Cloud storage or hosted mocking.
- Browser extension.
- iOS/Android on-device capture before desktop GA.
- Windows ARM64, Linux ARM64.
- Plugin marketplace.

## Platform support (v1)

| Platform | Version | Status |
|---|---|---|
| macOS | 13+ (arm64, x64) | Primary |
| Windows | 10/11 x64 | Ship |
| Linux | Ubuntu 22.04+/Fedora 38+ | v1.1 |
| Android | 10+ (API 29+) | Companion (remote) |
| iOS | 17+ | Companion (remote) |
