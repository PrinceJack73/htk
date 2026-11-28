# ADR-0007 — Mobile capture architecture

**Status:** proposed — to be resolved by spikes S2/S3 · Phase 0

## Context

The companions must eventually capture traffic on-device. Both platforms restrict this, differently:

- **Android:** `VpnService` can capture all app traffic, but requires a foreground service, a persistent notification, and Play policy justification. `VpnService.Builder.setHttpProxy()` (API 29+) lets the OS route HTTP through our local proxy, which is far simpler than a userspace TCP/IP stack.
- **iOS:** only a `NEPacketTunnelProvider` (all traffic, entitlement required) or `NEAppProxyProvider` (per-app, more restricted) can see traffic. The extension cannot host Flutter and has a small memory budget.

## Options

| Option | Android | iOS | Effort | Risk |
|---|---|---|---|---|
| A. Remote-only companion | — | — | Low | Low |
| B. Local HTTP proxy + OS routing | `setHttpProxy` | not available | Medium | Medium |
| C. Full packet tunnel + userspace stack (smoltcp) | TUN + smoltcp | TUN + smoltcp | High | High |
| D. B + C hybrid (HTTP via proxy, rest via tunnel) | hybrid | tunnel only | High | High |

## Decision (provisional)

- **v1 companion (Phase 4):** Option A — remote view of a desktop capture. No OS integration.
- **v2 (Phase 5):** **Option B on Android**; **Option C on iOS**, with Rust handling TLS termination and streaming metadata out of the extension rather than indexing locally.
- `smoltcp`-based tunnel on Android is deferred unless `setHttpProxy` coverage proves insufficient for target apps.

## Spike S2 findings (Android, 2026-11-28)

- `setHttpProxy` + a proxy-only `VpnService` (no IPv4 routes) does deliver app HTTPS to an upstream proxy;
  Chrome traffic was captured with the global proxy disabled.
- **Certificate trust is the real constraint on Android 14+.** The runtime store is
  `/apex/com.android.conscrypt/cacerts`, not `/system/etc/security/cacerts`; a shell-namespace tmpfs
  overlay did not reach app processes. User-CA install + app opt-in is the viable product path, with
  documented limits for apps that pin or ignore user CAs.
- A proxy-only VPN without a tun reader relies on an underlying network; cellular-only or captive-portal
  cases need route handling or a tun reader in Phase 5.
- The core still ran on the host. Moving it into the VpnService process (Rust `cdylib` + JNI) is build work,
  not protocol risk.

## Open questions (spike outputs must answer)

- S2: does `setHttpProxy` capture the target apps' HTTPS reliably, including apps that ignore proxy settings?
- S3: what is the extension's real memory ceiling on current iOS, and does a rustls-based MITM fit?
- Store policy: does a debugging VPN pass review without an enterprise distribution fallback?

## Consequences if rejected

If both spikes fail, mobile remains remote-only and Phase 5 is replaced by desktop depth (HTTP/3, gRPC, plugins). This is an acceptable outcome and must not delay the desktop GA.
