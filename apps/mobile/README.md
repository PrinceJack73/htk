# HTK Companion

Mobile companion for the HTK desktop debugging proxy. Pair with a desktop over
a pinned TLS connection, browse sessions and inspect live HTTP traffic, and on
Android optionally capture this phone's own proxy traffic over that same
authenticated link.

## What it does

- Pair with the desktop using a one-time link or manual pairing fields
- Pin the desktop certificate (SHA-256) before sending the pairing code
- Store the device token and connection in the platform secure store
- Browse sessions, stream live exchanges, and inspect request/response headers
  and bodies (JSON, text, hex) over the remote gRPC API
- Pause/resume remote capture and reconnect with backoff after drops
- **Android on-device capture:** a phone-local HTTP proxy relays raw HTTP and
  `CONNECT` bytes through one authenticated `ProxyTunnel` gRPC stream per
  client socket, while a proxy-only `VpnService` points Android apps at it
- Install the desktop CA as an Android **user CA** from inside the app
- Read-only remote view: no rules, replay or breakpoints yet

## Pairing

1. On the desktop open **Devices**, enable **Remote access**, and confirm the
   listen address (default `0.0.0.0:8091`).
2. Choose **Pair a phone** to get a one-time code, a QR code and a
   `htk://pair?...` link.
3. In this app paste the link (or enter host, port, pairing ID, code and
   fingerprint manually) and tap **Pair with desktop**.
4. The app verifies the certificate fingerprint, claims the pairing, and stores
   the token securely. The code expires after five minutes.

The phone must be on the same network and able to reach the advertised host and
port. If pairing fails, check the desktop listener status and fingerprint.

## Android on-device capture

Open the **Capture** tab after pairing. Capture needs Android 10 (API 29) or
newer and a desktop build that serves `ProxyTunnel` and `GetCaCertificate`.
Remote sessions keep working when capture is off; iOS shows “Android only for
now”.

1. **Install the CA.** Tap **Install CA certificate**. The app fetches the
   desktop CA with `GetCaCertificate`, writes the PEM to the app cache, and
   opens Android's certificate installer (`KeyChain.createInstallIntent`).
   Choose **CA certificate**, accept the warning, and confirm. Android stores
   it as a **user CA**, not a system CA.
2. **Enable capture.** The app starts the local proxy on `127.0.0.1` and waits
   for it to listen, then starts the VPN. Android asks for VPN consent once.
3. Use any app that honours the system HTTP proxy. Captured exchanges appear in
   **Sessions** under the desktop session.
4. **Disable** stops the VPN first, then the proxy. A persistent notification
   also has a **Stop capture** action. Capture stops automatically if the
   desktop connection closes, the device is revoked/disconnected, Android turns
   off the VPN, or another VPN takes over.

### VPN semantics

`HtkVpnService` is **proxy-only**. It calls `VpnService.Builder` with
`ProxyInfo.buildDirectProxy("127.0.0.1", <port>)`, adds one address for a valid
interface, and adds **no routes**. There is no tun reader and no userspace
TCP/IP stack. All actual traffic still leaves the phone over its normal
network; the OS only learns where to send HTTP proxy requests. The app excludes
its own package from the VPN so its pinned gRPC connection cannot loop back
through the proxy. If `establish()` fails (another VPN active, consent denied),
the app stops the proxy and reports the Android error instead of pretending
capture is on.

### Proxy and tunnel semantics

- The local proxy binds `127.0.0.1` only and accepts absolute-form HTTP proxy
  requests plus `CONNECT`.
- One `ProxyTunnel(stream TunnelData) returns (stream TunnelData)` call is
  opened per client socket over the existing pinned TLS channel, using the same
  bearer device token as every other companion RPC.
- Raw bytes are relayed both ways. Initial request bytes are forwarded
  unchanged, so the desktop proxy sees the original proxy request or `CONNECT`
  line and performs TLS interception.
- Client-to-desktop writes are bounded (512 KiB queue) and the desktop-to-client
  path awaits socket flushes, so a slow peer applies backpressure rather than
  growing memory without bound.
- Limits are enforced per proxy: 64 concurrent tunnels by default, a 20 s
  request-header timeout, a 15 s tunnel-open timeout and a 5 min idle timeout.
  Over-limit clients receive `503`; tunnel/offline failures receive `502`.
- Payload bytes and tokens are never logged. Only aggregate counters (active
  tunnels, rejected connections) are surfaced.

### CA limits (important)

- Apps that pin certificates, opt out of user CAs, or require certificate
  transparency will still reject the desktop CA. Their connections may appear
  but cannot be decrypted.
- A proxy-only VPN only covers apps that use the system HTTP proxy. Apps with
  their own networking stack, raw sockets or QUIC/HTTP/3 may bypass it.
- Android never lets an app silently confirm a user-CA install. The UI reports
  that the installer was opened; confirm under **Settings → Security →
  Encryption & credentials → User credentials** (naming varies by OEM).
- Remove the CA the same way when it is no longer needed. It remains trusted
  until removed.

## Security

- TLS certificate pinning; a mismatch aborts before the code is sent
- Device token and certificate stored with `flutter_secure_storage`
- Tokens are never logged or written to preferences
- Capture tunnels reuse the authenticated pinned channel; payload bytes are
  never logged
- Remote access is limited to read/control RPCs (status, sessions, exchanges,
  events, blobs, pause/resume, proxy tunnel, CA certificate); pairing/device
  administration stays desktop-only

## Development

```sh
flutter pub get
flutter test
flutter analyze
flutter build apk --debug
flutter build ios --simulator --debug
```

The gRPC stubs under `lib/src/proto` are generated from
`core/crates/htk-proto/proto/htk.proto`:

```sh
PATH="$HOME/.pub-cache/bin:$PATH" \
protoc -I ../../core/crates/htk-proto/proto \
  --dart_out=grpc:lib/src/proto \
  ../../core/crates/htk-proto/proto/htk.proto
```

Android capture code lives in:

- `lib/src/capture/local_http_proxy.dart` — loopback proxy and byte relay
- `lib/src/capture/phone_capture_controller.dart` — start/stop ordering, CA flow
- `android/.../HtkVpnService.kt` — proxy-only VpnService + notification
- `android/.../MainActivity.kt` — method channel, consent and CA installer

## Current limits

- On-device capture is **Android only**. iOS needs a Network Extension and is
  not part of this build; the Capture tab explains that and remote sessions
  still work.
- The desktop must implement `ProxyTunnel` and `GetCaCertificate` (landing
  separately). Older desktops fail with a clear “update HTK” message.
- Pinned apps, apps that ignore user CAs, and non-proxy-aware or QUIC traffic
  are not decrypted; see **Android on-device capture → CA limits**.
- QR display is on the desktop; the app accepts the copied link or manual fields
  (no camera scanner yet).
- No rules, replay or breakpoint controls on mobile yet.
