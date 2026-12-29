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
- Search a live session by text, host, or status class, and share any session
  as a HAR file through the system share sheet
- Pause/resume remote capture and reconnect with backoff after drops, with the
  attempt count and a **Retry now** action visible while reconnecting
- **Android on-device capture:** a phone-local HTTP proxy relays raw HTTP and
  `CONNECT` bytes through one authenticated `ProxyTunnel` gRPC stream per
  client socket, while a proxy-only `VpnService` points Android apps at it
- Install the desktop CA as an Android **user CA** (direct installer on
  Android 10, Downloads + Settings guidance on Android 11+)
- Read-only remote view: no rules, replay or breakpoints yet

## Pairing

1. On the desktop open **Devices**, enable **Remote access**, and confirm the
   listen address (default `0.0.0.0:8091`).
2. Choose **Pair a phone** to get a one-time code, a QR code and a
   `htk://pair?...` link.
3. In this app tap **Scan QR code** and point the camera at the desktop; a valid
   code pairs right away. Or paste the link (or enter host, port, pairing ID, code and
   fingerprint manually) and tap **Pair with desktop**. The link can also be
   opened directly: iOS registers the `htk` scheme (the system asks
   *Open in HTK Companion?* once) and Android matches `htk://pair`, which
   prefills the paste form. Nothing is submitted until you tap the button.
4. The app verifies the certificate fingerprint, claims the pairing, and stores
   the token securely. The code expires after five minutes.

The phone must be on the same network and able to reach the advertised host and
port. The offer advertises the listener's own bound address when it is specific,
otherwise the primary LAN IPv4. A wildcard `0.0.0.0`/`::` override is rejected
at daemon startup and normalised defensively, so a QR code never tells a phone
to dial a bind-only address. Loopback is advertised only when the listener is
actually bound to loopback (simulator or port-forwarded setups).

## Live sessions

Open a session from **Sessions** to stream new exchanges. The list keeps
updating while capture records; pause/resume and the live counters stay
available.

- **Session filter:** the Sessions list has a local filter field above the
  rows. Type part of a session name, or a state (`recording`, `paused`,
  `closed`), to narrow the list. It is entirely on-device: no RPC is sent,
  refresh and the HAR menu keep working, and **Clear filter** (or the field's
  clear button) restores every session.
- **Search:** type in the search field and submit. Search runs on the desktop
  with `SearchExchanges`, scoped to the open session, and replaces the live
  rows with stored matches until you clear it. Stale responses from a previous
  query, filter or session are ignored.
- **Paging:** each search loads up to 200 newest matches and a footer shows
  `Loaded N of M`. **Load more** requests the next page at the loaded row
  offset, appends de-duplicated results and stops when the desktop's total is
  reached. Changing the query, filter or session, or clearing search, resets
  paging to the first page.
- **Filters:** **All**, **2xx**, **3xx**, **4xx**, **5xx** and **Errors**.
  Status classes are applied by the desktop query. **Errors** is matched on
  this device from the 4xx/5xx (and failed) rows in pages loaded so far, so it
  can never claim a filtered server-side total: its footer reads
  `N errors in M matches loaded`, and **Load more** keeps fetching pages and
  appends only errors. Selecting a filter runs it immediately; **Clear search**
  returns to the live view.
- Search covers the desktop's stored exchanges, 200 per page. The live event
  stream keeps running in the background, so clearing search shows the current
  live list again.
- Search and HAR export use the desktop's `SearchExchanges` / `ExportSession`
  RPCs over the paired TLS link; desktop **0.9.2+** is required. Older desktops
  report the feature as unsupported and the app asks you to update the desktop.

## HAR export and sharing

Use **Share HAR** from the live session top bar, or the row overflow menu in
**Sessions**. The app asks the desktop to build a HAR (`ExportSession`), fetches
the complete document with `GetBlobRange`, writes a sanitized `<session>.har`
to the app temporary directory, and opens the system share sheet. The progress
banner names each stage: **Building HAR export…**, **Saving HAR file…**, then
**Opening share sheet…**. Success and error states appear above the list. File
writing and sharing are injected in tests, so no platform channel is used
there.

## Android on-device capture

Open the **Capture** tab after pairing. Capture needs Android 10 (API 29) or
newer and a desktop build that serves `ProxyTunnel` and `GetCaCertificate`.
Android 9 and older are reported as unsupported because `VpnService.Builder`
has no `setHttpProxy` before API 29. Remote sessions keep working when capture
is off; iOS shows “Android only for now”.

1. **Install the CA.** Tap **Install CA certificate**. The app fetches the
   desktop CA with `GetCaCertificate` and writes the PEM to the app cache.
   - **Android 10:** Android's installer opens directly
     (`KeyChain.createInstallIntent`). Choose **CA certificate**, accept the
     warning, and confirm.
   - **Android 11+:** apps are no longer allowed to start CA installation. The
     app exports `htk-ca-<fingerprint>.crt` to **Downloads** and opens Settings. Go
     to **Security & privacy → More security & privacy → Encryption &
     credentials → Install a certificate → CA certificate**, accept the
     warning, and pick the saved file. The same instructions are available in
     the app with **Android 11+ install steps**, and **Open Settings again**
     reopens Settings if you leave it before finishing.

   Android stores it as a **user CA**, not a system CA. HTTPS cannot be read
   until this is done. Most apps other than browsers ignore user CAs: after an
   app rejects the CA, the desktop relays its connections to that host unread
   for five minutes and lists them as `CONNECT` rows that name the app. To read
   your own app, allow user certificates in its debug build.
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
- Android never lets an app silently confirm a user-CA install. On Android 10
  the UI opens the installer; on Android 11+ it exports the CA and the user
  must finish under **Settings → Security → Encryption & credentials → Install
  a certificate** (naming varies by OEM).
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

## Pairing E2E against the real daemon

`tool/pairing_e2e.dart` is a repeatable end-to-end check. It starts its own
throwaway `htk daemon` on loopback (never `~/.htk`), then drives the companion's
real pinned TLS stack:

```sh
(cd ../../core && cargo build -p htk-cli --bin htk)
HTK_BIN=../../core/target/debug/htk dart run tool/pairing_e2e.dart
# add --keep to keep the daemon data directory for inspection
```

It fails with a non-zero exit and a per-check log. Coverage (50 checks):

- offer host/port/fingerprint are reachable and consistent; the pin is the
  SHA-256 of the leaf certificate, not the CA
- wrong fingerprint aborts before the code is sent; wrong code is reported as a
  bad pairing (not a revoked device); successful claim; replay rejected
- token/certificate/fingerprint survive a `CompanionStore` round trip and only
  the token hash is written to the daemon's `devices.json`
- authenticated `ListSessions`, `GetSessionExchanges`, `StreamEvents`,
  `GetBlobRange` (real proxy traffic through the daemon), pause/resume, and a
  rejected invalid request
- a live `StreamEvents` stream ends when the listener stops, the listener
  restarts on the same port, and the stored token still authenticates after a
  reconnect
- revoking the device makes capture RPCs and new streams `UNAUTHENTICATED`

### Simulator smoke check

```sh
flutter build ios --simulator --debug
xcrun simctl install booted build/ios/iphonesimulator/Runner.app
xcrun simctl launch booted tools.htk.companion
# with the daemon running and an offer printed by the desktop/Devices page:
xcrun simctl openurl booted 'htk://pair?host=…&port=…&id=…&code=…&fp=…'
```

iOS 27 asks *Open in HTK Companion?* for a link opened from outside the app;
accept it once and the paste form is prefilled. Headless CI cannot tap that
system alert, so the prefill is covered by widget tests and the alert itself is
the proof that the scheme is registered. Android uses an `htk://pair` intent
filter plus the same method channel; `adb shell am start -d 'htk://pair?…'`
behaves the same way.

## Current limits

- On-device capture is **Android only**. iOS needs a Network Extension and is
  not part of this build; the Capture tab explains that and remote sessions
  still work.
- Pinned apps, apps that ignore user CAs, and non-proxy-aware or QUIC traffic
  are not decrypted; see **Android on-device capture → CA limits**.
- The QR scanner needs camera permission. Without it, paste or open the link or
  use the manual fields.
- No rules, replay or breakpoint controls on mobile yet.
- Pairing codes still expire after five minutes and the remote listener must be
  enabled on the desktop for the whole session.
