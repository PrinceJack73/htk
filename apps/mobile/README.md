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
   fingerprint manually) and tap **Pair with desktop**.
4. The app verifies the certificate fingerprint, claims the pairing, and stores
   the token securely. The code expires after five minutes.

The phone must be on the same network and able to reach the advertised host and
port. If pairing fails, check the desktop listener status and fingerprint.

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

## Current limits

- Remote-only: Android `VpnService` and iOS Network Extension on-device capture
  are later phases (ADR-0007).
- QR display is on the desktop; the app accepts the copied link or manual fields
  (no camera scanner yet).
- No rules, replay or breakpoint controls on mobile yet.
