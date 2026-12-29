# ADR-0007 — Mobile capture architecture

**Status:** accepted; remote-only v1 shipped (2026-11-30), Android Option B
(proxy-only) implemented and paired with the desktop tunnel/CA transport. iOS
on-device capture remains future work.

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
- **On-device capture transport (daemon half).** The companion can run a
  phone-local HTTP proxy and tunnel each client connection over the existing
  pinned TLS gRPC channel (`ProxyTunnel`, raw bytes in both directions). The
  apps see only the phone-local proxy; the desktop MITM proxy stays bound to
  loopback, so no proxy listener is exposed on the LAN. This is not Option B/C
  capture yet (no `VpnService` or Network Extension).
  - The same device Bearer token as every other remote RPC guards the stream;
    unauthenticated and revoked tokens are rejected before a local connection
    is opened.
  - At most 64 concurrent tunnels per device; a device over the cap receives
    `RESOURCE_EXHAUSTED` instead of growing tasks and sockets without bound.
    Reads are 16 KiB into a bounded outgoing queue, and a stream closes after
    five minutes without traffic.
  - Client EOF half-closes the local TCP write side, proxy EOF ends the gRPC
    response, and reset/cancel or the idle timeout closes both directions.
  - `GetCaCertificate` returns `ca.pem` and its path, never the private key, so
    the phone can install the trust anchor. A missing or unconfigured CA fails
    with a clear status.
  - `CONNECT` tunnels preserve the requested `host:port`, so TLS origins on
    ports other than 443 work.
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

**CA installation.** `GetCaCertificate` → Dart writes the PEM to the app cache.
On Android 10 the app opens `KeyChain.createInstallIntent()` with
`EXTRA_CERTIFICATE`/`EXTRA_NAME`. On Android 11+ the OS refuses app-initiated
CA installs, so the app exports `htk-ca-<fingerprint>.crt` to Downloads through
`MediaStore` and opens Settings; the user finishes under Settings → Security →
Encryption & credentials → Install a certificate. Android installs it as a
**user CA**; the app reads `AndroidCAStore` to show whether this exact CA is installed. Apps that pin certificates
or ignore user CAs are not decryptable. When such an app rejects the CA over a
phone tunnel, the desktop relays that app's later connections to the host end to
end for five minutes (`tls_passthrough.rs`) so it stays online; `GetCaCertificate`
resets this so decryption is retried after an install. The companion names the
app in an `x-htk-app` header on `CONNECT`, from `getConnectionOwnerUid`. TLS
fingerprints alone are only the fallback: Google's apps look like Chrome.
Proxy-only capture does not cover
QUIC/non-proxy-aware stacks.

**Android 9 and older.** `VpnService.Builder.setHttpProxy()` is API 29+, so
proxy-only capture is unavailable. The native status reports `supported=false`
even while the service is stopped; the companion shows a clear “Android 10
required” state instead of starting the VPN or showing a permission error.
Supporting older releases would require a userspace TCP/IP stack (Option C).

**Lifecycle.** Enable order is proxy first, then VPN, so the listener exists
before Android routes to it. Disable order is VPN first, then proxy. The proxy
lives in the Flutter engine, so Back keeps the app in the background while
capturing, and swiping the app away stops the VPN with it. Capture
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

## Emulators and rooted devices over adb (2026-12-29)

The companion cannot make other apps trust HTK: since Android 7 they ignore
user certificates unless they opt in. With root, the desktop can add a *system*
certificate instead (`apps/desktop-react/electron/android.ts`):

- A tmpfs copy of the system certificates plus HTK's is mounted over
  `/system/etc/security/cacerts`. Android 14 and later read an APEX directory,
  so it is also bind-mounted there inside zygote's and every running app's mount
  namespace. A restart undoes all of it; the system partition is never written.
- `adb reverse` tunnels device port 18581 to HTK, so HTK stays on loopback. The
  port avoids 8081, which React Native's Metro also reverses.
- The proxy to restore is stored in the device's own settings
  (`htk_previous_proxy`), so a crash of the desktop app never strands a device.
- Play Store emulator images refuse root. Apps that pin certificates still
  refuse, and so do some apps on Android 17, which requires certificate
  transparency for apps that target it.

## Consequences if rejected

If both spikes fail, mobile remains remote-only and Phase 5 is replaced by desktop depth (HTTP/3, gRPC, plugins). This is an acceptable outcome and must not delay the desktop GA.

## Real pairing E2E verification (2026-11-30, 0.8.0)

`apps/mobile/tool/pairing_e2e.dart` runs the companion's real pinned TLS stack
(`PinnedPairingGateway`, `GrpcCompanionClient`, `CompanionStore`) against a
throwaway `htk daemon` started on loopback with `--remote on`. The checked run
passed 50/50 checks:

- offer host/port/fingerprint are reachable and agree with `RemoteStatus`; the
  pin is the SHA-256 of the leaf DER certificate (verified different from the
  CA), and the certificate returned by `ClaimPairing` is stored as PEM
- wrong fingerprint aborts as `pinMismatch` without creating a device; wrong
  code is a rejected pairing; replaying a claimed session is rejected
- successful claim, secure-store round trip, and only the token hash in
  `devices.json`
- authenticated `ListSessions`, `GetSessionExchanges`, `SearchExchanges`,
  `StreamEvents`, `GetBlobRange`, `ExportSession` over real proxy traffic,
  pause/resume, and a rejected invalid request
- stopping the listener ends a live stream promptly; restarting on the same
  port plus a fresh client reconnects with the stored token
- revoke makes capture RPCs and new streams `UNAUTHENTICATED`

Defects found and fixed by this pass:

- **Claim certificate encoding:** the daemon sends leaf DER bytes, the companion
  decoded them as UTF-8/PEM, so a real claim failed. The app now converts DER to
  PEM (and still accepts old PEM responses); the pin is re-verified against the
  stored PEM.
- **Wrong-code messaging:** `ClaimPairing` answers `UNAUTHENTICATED` for a bad
  code and `DEADLINE_EXCEEDED` for expiry, which the generic classifier rendered
  as "device revoked". Claim errors now map to a rejected pairing with an
  actionable message.
- **Host advertisement:** a wildcard `--remote-host`/setting could put `0.0.0.0`
  in the QR. The daemon now rejects wildcard/broadcast/multicast overrides,
  normalises them defensively, advertises the listener's own specific bound
  address, and falls back to LAN/loopback only for wildcard binds. The app also
  refuses to store an advertised wildcard host.
- **Listener stop hung on live streams:** tonic graceful shutdown waited for
  infinite `StreamEvents` streams; the listener task was aborted after a 2 s
  timeout while connection tasks survived, so clients never saw the drop. The
  remote capture now ends event streams via a watch channel on stop, with a Rust
  regression test.

Verified limits from this pass:

- iOS simulator build/install/launch and pairing screen render work; the `htk`
  scheme is registered (iOS 27 shows *Open in HTK Companion?*). Headless QA
  cannot accept that system alert, so URL prefilling is covered by widget tests
  and the alert is the OS-level proof.
- Android debug APK builds; no emulator/device was attached, so install and
  intent-prefill were not exercised.
- `ProxyTunnel` and `GetCaCertificate` remain contract-only: the v1 daemon
  answers `UNIMPLEMENTED` (this build also added those stubs so the proto
  compiles).
