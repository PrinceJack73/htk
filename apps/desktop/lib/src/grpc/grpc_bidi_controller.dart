/// Controller for one client-streaming or bidirectional gRPC call.
///
/// The controller owns the request queue, gRPC framing, JSON encoding and
/// decoding, ordering, timeout and terminal state. It talks to the daemon (or a
/// test double) through [GrpcBidiTransport], which is intentionally independent
/// of the generated protobuf API so this can merge before the daemon bidi RPC.
///
/// Typical use:
///
/// ```dart
/// final call = GrpcBidiController(
///   transport: transport,
///   schema: schema,
///   messageName: 'ChatMessage',
///   url: 'https://api.example/chat.Chat/Converse',
///   mode: GrpcBidiMode.bidi,
/// );
/// call.open();
/// call.sendJson('{"text":"hello"}');
/// await call.closeSend(); // when the client is done sending
/// ```
///
/// Messages sent before [open] are queued and flushed in order once the call
/// starts. For [GrpcBidiMode.unary] and [GrpcBidiMode.serverStreaming] the send
/// side closes automatically after the first message; the streaming modes keep
/// it open until [closeSend].
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import 'grpc_bidi_transport.dart';
import 'grpc_compression.dart';
import 'grpc_status.dart';
import 'proto_encode.dart';
import 'proto_schema.dart';

/// A validation, encoding or state error surfaced to the composer.
class GrpcBidiException implements Exception {
  const GrpcBidiException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// The client/server cardinality of the RPC being composed.
enum GrpcBidiMode {
  /// Exactly one request message and one response message.
  unary,

  /// Many request messages, one response message.
  clientStreaming,

  /// One request message, many response messages.
  serverStreaming,

  /// Many request messages and many response messages.
  bidi;

  /// Whether the client may send more than one message.
  bool get sendsMultipleMessages => this == clientStreaming || this == bidi;

  /// Whether the server may send more than one message.
  bool get expectsMultipleResponses => this == serverStreaming || this == bidi;

  /// Whether the request stream should half-close automatically after the
  /// first message.
  ///
  /// Unary and server-streaming calls have exactly one request, so leaving the
  /// send side open would stall a server that waits for EOF. Client-streaming
  /// and bidi calls need the caller to decide when it has finished.
  bool get closesSendAfterFirstMessage => !sendsMultipleMessages;

  /// Derive the mode from a method descriptor's streaming flags.
  static GrpcBidiMode fromMethodType({
    required bool clientStreaming,
    required bool serverStreaming,
  }) {
    if (clientStreaming && serverStreaming) return GrpcBidiMode.bidi;
    if (clientStreaming) return GrpcBidiMode.clientStreaming;
    if (serverStreaming) return GrpcBidiMode.serverStreaming;
    return GrpcBidiMode.unary;
  }
}

/// Whether [mode] should close the send side after the first request message.
///
/// Kept as a top-level helper so call sites and tests can use the rule without
/// reaching into the enum.
bool grpcClosesSendAfterFirstMessage(GrpcBidiMode mode) =>
    mode.closesSendAfterFirstMessage;

/// A request message that the controller encoded, framed and handed to the
/// transport.
///
/// This record lets the UI show the client side as well as the response. It is
/// controller-owned; a daemon adapter would map [frame] to an
/// `ApiStreamClientMessage(kind: 'data')` payload.
class GrpcBidiSentMessage {
  const GrpcBidiSentMessage({
    required this.index,
    required this.json,
    required this.value,
    required this.bytes,
    required this.frame,
    required this.sentAt,
  });

  /// Zero-based send order.
  final int index;

  /// The JSON text supplied by the user.
  final String json;

  /// The parsed JSON value that was encoded.
  final Object? value;

  /// The uncompressed protobuf payload before the gRPC frame header.
  final Uint8List bytes;

  /// The exact framed bytes passed to [GrpcBidiTransport.send].
  final Uint8List frame;

  final DateTime sentAt;

  /// Number of framed bytes sent, including the five-byte header.
  int get byteCount => frame.length;
}

/// One complete inbound DATA message, decoded with the imported schema.
class GrpcBidiReceivedMessage {
  const GrpcBidiReceivedMessage({
    required this.index,
    required this.bytes,
    required this.compressed,
    required this.value,
    required this.json,
    required this.decodeError,
    required this.receivedAt,
  });

  /// Zero-based arrival order across the whole call.
  final int index;

  /// The decompressed protobuf payload without the gRPC frame header.
  final Uint8List bytes;

  /// Whether the peer set the gRPC compressed flag on the wire.
  final bool compressed;

  /// JSON-like decoded value, or null when decoding failed.
  final Object? value;

  /// Pretty-printed JSON for display, or null when decoding failed.
  final String? json;

  /// Why decoding failed, or null on success.
  final String? decodeError;

  final DateTime receivedAt;

  /// Payload size, excluding the five-byte gRPC header.
  int get byteCount => bytes.length;
}

class GrpcBidiController extends ChangeNotifier {
  GrpcBidiController({
    required this.transport,
    required this.schema,
    required this.messageName,
    required this.url,
    this.metadata = const {},
    this.mode = GrpcBidiMode.bidi,
    this.timeoutMs = 60000,
    this.compression = GrpcCompression.identity,
  });

  final GrpcBidiTransport transport;
  final ProtoSchema schema;
  final String messageName;
  final String url;
  final Map<String, String> metadata;
  final GrpcBidiMode mode;
  final int timeoutMs;

  /// Outbound message compression. Inbound frames use the response
  /// `grpc-encoding` header independently.
  final GrpcCompression compression;

  final List<GrpcBidiReceivedMessage> messages = [];
  final List<GrpcBidiSentMessage> sentMessages = [];
  final Map<String, String> headers = {};
  final Map<String, String> trailers = {};

  final GrpcFrameCodec _frames = GrpcFrameCodec();
  final List<_PendingMessage> _queue = [];

  StreamSubscription<GrpcBidiEvent>? _subscription;
  Timer? _timeout;
  DateTime? _startedAt;
  int? _status;
  int? _grpcStatus;
  String? _grpcMessage;
  GrpcStatusDetails? _grpcDetails;
  GrpcCompression _responseEncoding = GrpcCompression.identity;
  int _receivedBytes = 0;
  int _sentBytes = 0;
  int _durationMs = 0;
  String? _protocol;
  String? _finalUrl;
  String? _error;
  bool _running = false;
  bool _done = false;
  bool _opened = false;
  bool _sendClosed = false;
  bool _closeRequested = false;
  bool _disposed = false;

  bool get running => _running;
  bool get done => _done;
  int? get status => _status;

  /// The gRPC status from `grpc-status`, or null when the peer did not send it.
  int? get grpcStatus => _grpcStatus;

  /// The decoded `grpc-message` trailer, if any.
  String? get grpcMessage => _grpcMessage;

  /// Decoded `grpc-status-details-bin`, if the peer sent it.
  GrpcStatusDetails? get grpcStatusDetails => _grpcDetails;

  /// Whether the peer reported `grpc-status: 0`. Missing status is not OK.
  bool get grpcOk => _grpcStatus == 0;

  int get receivedBytes => _receivedBytes;
  int get sentBytes => _sentBytes;
  int get durationMs => _durationMs;
  String? get protocol => _protocol;
  String? get finalUrl => _finalUrl;
  String? get error => _error;
  int get pendingBytes => _frames.pendingBytes;

  /// Whether the request stream is half-closed (automatically or explicitly).
  bool get sendClosed => _sendClosed;

  /// Messages accepted by [sendJson] but not yet handed to the transport.
  int get queuedMessages => _queue.length;

  /// Start the call. Safe to call once; repeated calls are ignored.
  ///
  /// Messages queued before this call are flushed in order. Invalid URLs end
  /// the call with [error] instead of throwing, matching the existing stream
  /// controller.
  void open() {
    if (_running || _done || _disposed) return;
    final uri = Uri.tryParse(url.trim());
    if (uri == null || uri.host.isEmpty) {
      _fail('Enter a valid gRPC URL.');
      return;
    }
    if (uri.scheme != 'https') {
      _fail('Streaming currently requires an https:// URL (h2).');
      return;
    }

    _startedAt = DateTime.now();
    _running = true;
    notifyListeners();

    final Stream<GrpcBidiEvent> events;
    try {
      events = transport.open(
        url: url.trim(),
        metadata: metadata,
        compression: compression,
        timeoutMs: timeoutMs,
      );
    } on Object catch (error) {
      _fail('Could not open the gRPC call: $error');
      return;
    }
    _opened = true;
    _subscription = events.listen(
      _onEvent,
      onError: (Object error) {
        _error = error.toString();
        _finish();
      },
      onDone: () {
        if (_disposed || _done) return;
        if (_frames.pendingBytes > 0) {
          _fail(
            'The stream ended with ${_frames.pendingBytes} bytes of an '
            'incomplete gRPC frame.',
          );
        } else {
          _finish();
        }
      },
      cancelOnError: false,
    );
    _timeout = Timer(Duration(milliseconds: timeoutMs), _onTimeout);

    final queued = List<_PendingMessage>.of(_queue);
    _queue.clear();
    for (final pending in queued) {
      if (_done) return;
      _sendPending(pending);
    }
    if (_closeRequested && !_sendClosed) {
      _sendClosed = true;
      unawaited(transport.closeSend());
    }
  }

  /// Encode [messageJson] as [messageName], frame it, and send or queue it.
  ///
  /// Throws [GrpcBidiException] for invalid JSON, schema or send state so the
  /// composer can show the error without ending a healthy session.
  void sendJson(String messageJson) {
    if (_disposed) throw const GrpcBidiException('The dialog is closed.');
    if (_done) throw const GrpcBidiException('The call has already finished.');
    if (_sendClosed) {
      throw const GrpcBidiException('The send side is already closed.');
    }
    if (mode.closesSendAfterFirstMessage &&
        (_queue.isNotEmpty || sentMessages.isNotEmpty)) {
      throw GrpcBidiException(
        '${mode.name} calls send exactly one message. '
        'Close the send side instead of sending another.',
      );
    }

    Object? value;
    try {
      value = jsonDecode(messageJson);
    } on FormatException catch (error) {
      throw GrpcBidiException('Message JSON is invalid: ${error.message}');
    }
    late final Uint8List bytes;
    late final Uint8List frame;
    try {
      bytes = encodeMessage(schema, messageName, value);
      final payload = compressGrpcMessage(compression, bytes);
      frame = _frames.encode(payload, compressed: !compression.isIdentity);
    } on Object catch (error) {
      throw GrpcBidiException('Could not encode $messageName: $error');
    }
    final pending = _PendingMessage(
      json: messageJson,
      value: value,
      bytes: bytes,
      frame: frame,
    );
    if (!_opened) {
      _queue.add(pending);
      notifyListeners();
      return;
    }
    _sendPending(pending);
  }

  void _sendPending(_PendingMessage pending) {
    transport.send(pending.frame);
    sentMessages.add(
      GrpcBidiSentMessage(
        index: sentMessages.length,
        json: pending.json,
        value: pending.value,
        bytes: pending.bytes,
        frame: pending.frame,
        sentAt: DateTime.now(),
      ),
    );
    _sentBytes += pending.frame.length;
    notifyListeners();

    // Unary and server-streaming calls have a single request. Half-close now
    // so a server waiting for EOF can produce its response.
    if (mode.closesSendAfterFirstMessage && !_sendClosed) {
      _sendClosed = true;
      unawaited(transport.closeSend());
    }
  }

  /// Half-close the request stream after any queued messages have been sent.
  ///
  /// For client-streaming and bidi calls this is how the caller signals that it
  /// has finished sending. Calling it more than once is harmless.
  Future<void> closeSend() async {
    if (_disposed || _done || _sendClosed) return;
    _closeRequested = true;
    if (!_opened || _queue.isNotEmpty) return;
    _sendClosed = true;
    notifyListeners();
    await transport.closeSend();
  }

  void _onEvent(GrpcBidiEvent event) {
    if (_disposed) return;
    switch (event) {
      case GrpcBidiHeaders():
        if (event.status > 0) _status = event.status;
        if (event.protocol.isNotEmpty) _protocol = event.protocol;
        if (event.finalUrl.isNotEmpty) _finalUrl = event.finalUrl;
        for (final header in event.headers) {
          headers[header.name] = header.value;
        }
        if (!_applyResponseEncoding()) return;
        _refreshGrpcStatus();
      case GrpcBidiData():
        _receivedBytes += event.data.length;
        if (event.data.isNotEmpty) {
          final List<GrpcFrame> frames;
          try {
            frames = _frames.addChunk(event.data);
          } on Object catch (error) {
            _fail('Could not split gRPC frames: $error', cancelTransport: true);
            return;
          }
          for (final frame in frames) {
            final Uint8List payload;
            try {
              payload = _decompress(frame);
            } on GrpcCompressionException catch (error) {
              _fail(error.message, cancelTransport: true);
              return;
            }
            _recordFrame(frame, payload);
          }
        }
      case GrpcBidiTrailers():
        for (final trailer in event.trailers) {
          trailers[trailer.name] = trailer.value;
        }
        _refreshGrpcStatus();
      case GrpcBidiComplete():
        if (event.status > 0) _status = event.status;
        _durationMs = event.durationMs;
        if (event.protocol.isNotEmpty) _protocol = event.protocol;
        if (event.finalUrl.isNotEmpty) _finalUrl = event.finalUrl;
        if (_frames.pendingBytes > 0) {
          _fail(
            'The stream ended with ${_frames.pendingBytes} bytes of an '
            'incomplete gRPC frame.',
            cancelTransport: true,
          );
          return;
        }
        _finish();
      case GrpcBidiError():
        _error = event.message.isEmpty ? 'The stream failed.' : event.message;
        _finish();
    }
    notifyListeners();
  }

  bool _applyResponseEncoding() {
    try {
      _responseEncoding = grpcCompressionFromHeader(headers['grpc-encoding']);
      return true;
    } on GrpcCompressionException catch (error) {
      _fail(error.message, cancelTransport: true);
      return false;
    }
  }

  void _refreshGrpcStatus() {
    final status = parseGrpcStatus(headers: headers, trailers: trailers);
    _grpcStatus = status.code;
    _grpcMessage = status.message;
    _grpcDetails = status.details;
  }

  Uint8List _decompress(GrpcFrame frame) {
    if (!frame.compressed) return frame.message;
    try {
      return decompressGrpcMessage(_responseEncoding, frame.message);
    } on GrpcCompressionException catch (error) {
      throw GrpcCompressionException(
        'Could not decompress a compressed gRPC message using '
        '${_responseEncoding.wireName}: ${error.message}',
      );
    }
  }

  void _recordFrame(GrpcFrame frame, Uint8List payload) {
    Object? value;
    String? json;
    String? decodeError;
    try {
      value = decodeMessage(schema, messageName, payload);
      json = const JsonEncoder.withIndent('  ').convert(value);
    } on Object catch (error) {
      decodeError = error.toString();
    }
    messages.add(
      GrpcBidiReceivedMessage(
        index: messages.length,
        bytes: payload,
        compressed: frame.compressed,
        value: value,
        json: json,
        decodeError: decodeError,
        receivedAt: DateTime.now(),
      ),
    );
  }

  void _onTimeout() {
    if (_disposed || _done) return;
    _error = 'The stream timed out after ${timeoutMs}ms.';
    _finish();
    unawaited(_subscription?.cancel());
    _subscription = null;
    unawaited(transport.cancel());
  }

  void _fail(String message, {bool cancelTransport = false}) {
    _error = message;
    _finish();
    if (cancelTransport) {
      unawaited(_subscription?.cancel());
      _subscription = null;
      unawaited(transport.cancel());
    }
  }

  void _finish() {
    if (_done) {
      if (!_disposed) notifyListeners();
      return;
    }
    _running = false;
    _done = true;
    _timeout?.cancel();
    _timeout = null;
    if (_durationMs == 0 && _startedAt != null) {
      _durationMs = DateTime.now().difference(_startedAt!).inMilliseconds;
    }
    if (!_disposed) notifyListeners();
  }

  /// Cancel the call and leave a terminal, non-error state.
  Future<void> cancel() async {
    if (_disposed) return;
    _timeout?.cancel();
    _timeout = null;
    await _subscription?.cancel();
    _subscription = null;
    try {
      await transport.cancel();
    } on Object catch (error) {
      _error ??= error.toString();
    }
    _finish();
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _timeout?.cancel();
    _timeout = null;
    unawaited(_subscription?.cancel());
    _subscription = null;
    unawaited(transport.cancel());
    super.dispose();
  }
}

class _PendingMessage {
  const _PendingMessage({
    required this.json,
    required this.value,
    required this.bytes,
    required this.frame,
  });

  final String json;
  final Object? value;
  final Uint8List bytes;
  final Uint8List frame;
}
