# Vendored `h3` 0.0.8 (temporary fork)

This directory is an unmodified copy of the `h3` crate 0.0.8 from crates.io
(`h3-0.0.8.crate`) with one additive patch. It is wired in through
`[patch.crates-io]` in `core/Cargo.toml`; `h3-quinn` 0.0.10 is unchanged and
still compiles against it because the patch touches no trait or stream type.

Remove the fork as soon as an `h3` release exposes an RFC 9220 WebSocket
protocol value.

## Patch

`src/ext.rs`:

- add `Protocol::WEBSOCKET` (`ProtocolInner::WebSocket`)
- `Protocol::as_str()` returns `"websocket"` for it
- `Protocol::from_str()` accepts `"websocket"`

That is the entire diff. Everything else needed for RFC 9220 extended CONNECT
already exists upstream:

- `SETTINGS_ENABLE_CONNECT_PROTOCOL` is emitted when the client/server builder
  calls `enable_extended_connect(true)`;
- `Pseudo::request` copies a `Protocol` extension into `:protocol` for
  `CONNECT` requests;
- `Header::try_from` parses `:protocol` and inserts the `Protocol` extension on
  the [`http::Request`] handed to the server;
- `SendRequest::send_request` returns a bidirectional stream whose send side
  stays open for WebSocket DATA when the request is never finished.

## Diff

```diff
--- a/src/ext.rs
+++ b/src/ext.rs
@@
     /// RFC 9298 protocol
     pub const CONNECT_UDP: Protocol = Protocol(ProtocolInner::ConnectUdp);
+    /// RFC 9220 protocol (`:protocol=websocket`)
+    pub const WEBSOCKET: Protocol = Protocol(ProtocolInner::WebSocket);
@@
             ProtocolInner::WebTransport => "webtransport",
             ProtocolInner::ConnectUdp => "connect-udp",
+            ProtocolInner::WebSocket => "websocket",
@@
 enum ProtocolInner {
     WebTransport,
     ConnectUdp,
+    WebSocket,
@@
             "webtransport" => Ok(Self(ProtocolInner::WebTransport)),
             "connect-udp" => Ok(Self(ProtocolInner::ConnectUdp)),
+            "websocket" => Ok(Self(ProtocolInner::WebSocket)),
             _ => Err(InvalidProtocol),
```
