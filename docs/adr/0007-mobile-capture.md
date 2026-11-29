# ADR-0007 — Mobile capture architecture

**Status:** accepted for remote-only v1 (2026-11-30) · Phase 4 companion
daemon landed; on-device capture remains a later option.

**Decision boundary:** v1 ships **Option A (remote-only)**. The desktop daemon
serves a TLS gRPC listener on the LAN; the companion pins the listener's
certificate, pairs with a short one-time code, and receives a revocable device
token. There is **no VPN, Network Extension, VpnService, TUN device, or
userspace TCP/IP stack in v1**. Options B–D stay future work and must not delay
the desktop GA.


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

## Decision

- **v1 companion (Phase 4):** Option A — remote view of a desktop capture. No OS integration.
- **v2 (Phase 5):** **Option B on Android**; **Option C on iOS**, with Rust handling TLS termination and streaming metadata out of the extension rather than indexing locally.
- `smoltcp`-based tunnel on Android is deferred unless `setHttpProxy` coverage proves insufficient for target apps.

## Remote-only v1 implementation (2026-11-30)

- The daemon owns an **off-by-default** TLS gRPC listener (`--remote on`,
  `--remote-listen`, settings `remote_access`/`remote_listen`/`remote_host`).
  Local loopback control stays plaintext + the daemon token file.
- Identity lives under `~/.htk/remote` (`cert.pem`, `key.pem`, private
  `ca.pem`/`ca-key.pem`, keys 0600) with SANs for the hostname, loopback and the
  primary LAN IPv4 address. Companions pin **SHA-256 of the leaf DER
  certificate**; they do not use the public web PKI.
- Pairing starts on the local control service (`BeginPairing`) and returns a
  six-digit code, five-minute expiry, fingerprint, certificate, host and port.
  `ClaimPairing` is accepted **only over TLS**; it consumes the single-use
  session (max five attempts, constant-time code comparison) and returns a
  32-byte base64url device token exactly once. Only its SHA-256 hash and a
  display prefix are stored in `~/.htk/devices.json` (0600, atomic).
- Every remote RPC after the claim requires `authorization: Bearer <device
  token>`; revocation takes effect immediately and `last_seen` is refreshed.
  Remote access is limited to status, sessions, exchanges, event streaming,
  blobs, pause and resume. Destructive, administrative and desktop-only RPCs
  answer `UNIMPLEMENTED`; device/pairing management stays local.
- `SetRemoteAccess` starts/stops the listener at runtime (bind errors land in
  `RemoteStatus.error`) and persists the preference for the next start.
- **Out of scope here:** VPN/`VpnService`, Network Extension, TUN, captive
  portals and on-device packet capture. Those are Option B/C work and require
  separate spikes and entitlements.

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
