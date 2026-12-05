/// Transport boundary for client-streaming and bidirectional gRPC calls.
///
/// This interface is deliberately independent of the generated daemon API so
/// [GrpcBidiController] can land before the daemon gains a bidi RPC. The
/// controller owns every type crossing this boundary; an adapter translates
/// them to and from the protobuf messages once that RPC exists:
///
/// * [GrpcBidiHeaders] -> `ApiStreamEvent(kind: 'headers')`
/// * [GrpcBidiData] -> `ApiStreamEvent(kind: 'data')`
/// * [GrpcBidiTrailers] -> `ApiStreamEvent(kind: 'trailers')`
/// * [GrpcBidiComplete] -> `ApiStreamEvent(kind: 'complete')`
/// * [GrpcBidiError] -> `ApiStreamEvent(kind: 'error')`
/// * [GrpcBidiTransport.send] receives complete gRPC frames (the five-byte
///   header plus payload) -> `ApiStreamClientMessage(kind: 'data')`
/// * [GrpcBidiTransport.closeSend] -> `ApiStreamClientMessage(kind:
///   'close_send')` (or the equivalent half-close on the bidi RPC)
/// * [GrpcBidiTransport.cancel] -> bidi RPC cancellation, not a client message.
///
/// Adapters must not invent extra semantics here: framing, JSON encoding and
/// decoding, ordering, timeouts and error handling all belong to the
/// controller. A transport only moves bytes and lifecycle events.
library;

import 'dart:typed_data';

import 'grpc_compression.dart';

/// One HTTP/2 header or trailer pair, without the generated `Header` type.
class GrpcBidiHeader {
  const GrpcBidiHeader(this.name, this.value);

  final String name;
  final String value;
}

/// Inbound event from a client-streaming or bidi gRPC call.
///
/// The hierarchy mirrors the daemon's stream event kinds while staying neutral
/// so tests and future daemon adapters use the same controller.
sealed class GrpcBidiEvent {
  const GrpcBidiEvent();
}

/// Initial response headers, including the HTTP status where available.
class GrpcBidiHeaders extends GrpcBidiEvent {
  const GrpcBidiHeaders({
    this.status = 0,
    this.headers = const [],
    this.protocol = '',
    this.finalUrl = '',
  });

  final int status;
  final List<GrpcBidiHeader> headers;
  final String protocol;
  final String finalUrl;
}

/// A chunk of the response DATA stream. Chunks may split gRPC frames anywhere;
/// the controller feeds them through `GrpcFrameCodec` and only emits complete
/// messages.
class GrpcBidiData extends GrpcBidiEvent {
  const GrpcBidiData(this.data);

  final Uint8List data;
}

/// Trailing metadata received before the call completes.
class GrpcBidiTrailers extends GrpcBidiEvent {
  const GrpcBidiTrailers(this.trailers);

  final List<GrpcBidiHeader> trailers;
}

/// Terminal response summary. `status` is the HTTP status, not the gRPC status;
/// gRPC status lives in the `grpc-status` trailer.
class GrpcBidiComplete extends GrpcBidiEvent {
  const GrpcBidiComplete({
    this.status = 0,
    this.durationMs = 0,
    this.protocol = '',
    this.finalUrl = '',
    this.redirectCount = 0,
  });

  final int status;
  final int durationMs;
  final String protocol;
  final String finalUrl;
  final int redirectCount;
}

/// A transport-level failure. The controller treats this as terminal.
class GrpcBidiError extends GrpcBidiEvent {
  const GrpcBidiError(this.message);

  final String message;
}

/// Opens a streaming gRPC call and moves framed bytes for it.
///
/// [open] starts the call and returns its inbound event stream. [send] takes a
/// complete gRPC frame (header included) and must preserve call order; it is
/// only called after [open]. [closeSend] half-closes the request stream while
/// leaving the response stream readable. [cancel] tears the whole call down.
///
/// Implementations should return a broadcast or single-subscription stream that
/// emits nothing after [cancel]; the controller tolerates late events.
abstract class GrpcBidiTransport {
  /// [compression] is the outbound `grpc-encoding`; [timeoutMs] becomes the
  /// `grpc-timeout` header. The controller still owns its own local timer.
  Stream<GrpcBidiEvent> open({
    required String url,
    required Map<String, String> metadata,
    GrpcCompression compression = GrpcCompression.identity,
    int? timeoutMs,
  });

  void send(List<int> data);

  Future<void> closeSend();

  Future<void> cancel();
}
