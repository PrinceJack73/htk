# ADR-0007 — Mobile capture architecture

**Status:** accepted; remote-only v1 shipped (2026-11-30), Android Option B
(proxy-only) implemented on `mobile-vpn`. iOS on-device capture remains future
work.

**Decision boundary:** v1 shipped **Option A (remote-only)**. The desktop daemon
serves a TLS gRPC listener on the LAN; the companion pins the listener's
certificate, pairs with a short one-time code, and receives a revocable device
token. The Android companion now adds **Option B**: a proxy-only `VpnService`
plus a phone-local HTTP proxy tunnelled over that same authenticated TLS gRPC
connection. iOS still has no on-device capture. No TUN device, route capture,
userspace TCP/IP stack or Network Extension ships in this change.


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

- **v1 companion (Phase 4):** Option A — remote view of a desktop capture. No OS
  integration. (Shipped.)
- **v2 (Phase 5):** **Option B on Android** — implemented as the proxy-only
  VpnService + phone-local proxy described below. **Option C on iOS** remains
  future work, with Rust handling TLS termination and streaming metadata out of
  the extension rather than indexing locally.
- `smoltcp`-based tunnel on Android is deferred unless `setHttpProxy` coverage
  proves insufficient for target apps.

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

## Android on-device capture implementation (2026-11-30)

**Contract.** `core/crates/htk-proto/proto/htk.proto` adds:

```proto
rpc ProxyTunnel(stream TunnelData) returns (stream TunnelData);
rpc GetCaCertificate(Empty) returns (CaCertificate);
message TunnelData { bytes data = 1; }
message CaCertificate { bytes pem = 1; string path = 2; }
```

The mobile stubs under `apps/mobile/lib/src/proto` are regenerated from that
file. The tunnel and CA RPCs are part of the authenticated remote surface; the
mobile app reuses the existing pinned TLS channel and bearer device token. The
desktop-side handlers land separately; tests use a fake tunnel source.

**Proxy-only VPN.** `HtkVpnService` calls `VpnService.Builder` with
`ProxyInfo.buildDirectProxy("127.0.0.1", <port>)`, one interface address, and
**no routes**. It never reads the tun descriptor, has no userspace stack, and
excludes the companion package with `addDisallowedApplication`. The service is
a foreground service with an ongoing notification and a **Stop capture** action;
`onRevoke`/`onDestroy` close the descriptor. If `establish()` fails, the Dart
controller stops the local proxy and surfaces the Android error.

**Phone-local proxy.** The app binds a loopback-only `ServerSocket` and parses
the initial request head (absolute-form or `CONNECT`). It opens exactly one
`ProxyTunnel` bidi stream per accepted client socket and forwards the original
head plus all subsequent bytes unchanged, so the desktop proxy sees the normal
proxy request line and performs TLS interception. Client-to-desktop writes use a
bounded 512 KiB queue; desktop-to-client writes await socket flushes. Per proxy:
64 concurrent tunnels, 20 s header timeout, 15 s open timeout, 5 min idle
timeout; over-limit gets `503`, unavailable tunnel gets `502`. Payloads and
tokens are never logged.

**CA installation.** `GetCaCertificate` → Dart writes the PEM to the app cache →
`KeyChain.createInstallIntent()` with `EXTRA_CERTIFICATE`/`EXTRA_NAME`. Android
installs it as a **user CA**. The app cannot silently confirm a user-CA install,
so status is “installer opened”; users confirm under Settings → Security →
Encryption & credentials → User credentials. Apps that pin certificates or
ignore user CAs are not decryptable, and proxy-only capture does not cover
QUIC/non-proxy-aware stacks.

**Lifecycle.** Enable order is proxy first, then VPN, so the listener exists
before Android routes to it. Disable order is VPN first, then proxy. Capture
stops automatically when the desktop link closes (disconnect, revoke, stream
loss), Android disables/revokes the VPN, or another VPN takes over. Remote
session viewing continues to work while capture is off. iOS shows “Android only
for now”.

**Out of scope here:** daemon tunnel/CA handlers, TUN/routing capture, HTTP/3
interception, iOS Network Extension, Play policy/signing.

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
