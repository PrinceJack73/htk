# HTK Companion

Remote-only mobile companion for the HTK desktop debugging proxy. Pair with a
desktop over a pinned TLS connection, then browse sessions and inspect live
HTTP traffic from your phone.

## What it does

- Pair with the desktop using a one-time link or manual pairing fields
- Pin the desktop certificate (SHA-256) before sending the pairing code
- Store the device token and connection in the platform secure store
- Browse sessions, stream live exchanges, and inspect request/response headers
  and bodies (JSON, text, hex) over the remote gRPC API
- Pause/resume remote capture and reconnect with backoff after drops
- Read-only v1: no rules, replay, breakpoints or on-device capture yet

## Pairing

1. On the desktop open **Devices**, enable **Remote access**, and confirm the
   listen address (default `0.0.0.0:8091`).
2. Choose **Pair a phone** to get a one-time code, a QR code and a
   `htk://pair?...` link.
3. In this app paste the link (or enter host, port, pairing ID, code and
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

## Security

- TLS certificate pinning; a mismatch aborts before the code is sent
- Device token and certificate stored with `flutter_secure_storage`
- Tokens are never logged or written to preferences
- Remote access is limited to read/control RPCs (status, sessions, exchanges,
  events, blobs, pause/resume); pairing/device administration stays desktop-only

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
protoc -I ../../core/crates/htk-proto/proto \
  --dart_out=grpc:lib/src/proto \
  ../../core/crates/htk-proto/proto/htk.proto
```

## Pairing E2E against the real daemon

`tool/pairing_e2e.dart` is a repeatable end-to-end check. It starts its own
throwaway `htk daemon` on loopback (never `~/.htk`), then drives the companion's
real pinned TLS stack:

```sh
export CARGO_TARGET_DIR=/Users/zari/Sources/htk-target
(cd ../../core && cargo build -p htk-cli --bin htk)
HTK_BIN=$CARGO_TARGET_DIR/debug/htk dart run tool/pairing_e2e.dart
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

- Remote-only: Android `VpnService` and iOS Network Extension on-device capture
  are later phases (ADR-0007). `ProxyTunnel`/`GetCaCertificate` exist in the
  contract but the v1 daemon answers `UNIMPLEMENTED`.
- QR display is on the desktop; the app accepts the copied/opened link or manual
  fields (no camera scanner yet).
- No rules, replay or breakpoint controls on mobile yet.
- Pairing codes still expire after five minutes and the remote listener must be
  enabled on the desktop for the whole session.
