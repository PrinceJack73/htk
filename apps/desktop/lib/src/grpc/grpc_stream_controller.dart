/// Controller for one server-streaming gRPC call.
///
/// The daemon exposes a unary request with a streamed response. This controller
/// builds the gRPC-framed request, watches the event stream, splits DATA chunks
/// into complete gRPC messages and decodes each message with the imported or
/// reflected schema.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../proto/htk.pb.dart';
import 'grpc_compression.dart';
import 'grpc_status.dart';
import 'grpc_transport.dart';
import 'proto_encode.dart';
import 'proto_schema.dart';

class GrpcStreamException implements Exception {
  const GrpcStreamException(this.message);

  final String message;

  @override
  String toString() => message;
}

class GrpcStreamMessage {
  const GrpcStreamMessage({
    required this.index,
    required this.bytes,
    required this.compressed,
    required this.decoded,
    required this.receivedAt,
  });

  final int index;
  final Uint8List bytes;
  final bool compressed;
  final String? decoded;
  final DateTime receivedAt;
}

/// Pure request builder used by the dialog and tests.
String buildGrpcStreamDocument({
  required ProtoSchema schema,
  required String messageName,
  required String url,
  required String messageJson,
  Map<String, String> metadata = const {},
  int timeoutMs = 60000,
  GrpcCompression compression = GrpcCompression.identity,
  GrpcTransport transport = GrpcTransport.auto,
}) {
  final uri = Uri.tryParse(url.trim());
  if (uri == null || uri.host.isEmpty) {
    throw const GrpcStreamException('Enter a valid gRPC URL.');
  }
  if (uri.scheme != 'https') {
    throw const GrpcStreamException(
      'Streaming requires an https:// URL (h2 or h3).',
    );
  }
  Object? value;
  try {
    value = jsonDecode(messageJson);
  } on FormatException catch (error) {
    throw GrpcStreamException('Message JSON is invalid: ${error.message}');
  }
  final encoded = encodeMessage(schema, messageName, value);
  final payload = compressGrpcMessage(compression, encoded);
  final framed = GrpcFrameCodec().encode(
    payload,
    compressed: !compression.isIdentity,
  );
  final headers = <Map<String, String>>[
    {'name': 'content-type', 'value': 'application/grpc+proto'},
    {'name': 'te', 'value': 'trailers'},
    {'name': 'grpc-encoding', 'value': compression.wireName},
    {'name': 'grpc-accept-encoding', 'value': grpcAcceptedEncodings},
    {'name': 'grpc-timeout', 'value': formatGrpcTimeout(timeoutMs)},
    for (final entry in metadata.entries)
      if (entry.key.trim().isNotEmpty)
        {'name': entry.key.trim(), 'value': entry.value.trim()},
  ];
  return jsonEncode({
    'method': 'POST',
    'url': url.trim(),
    'headers': headers,
    'body': {'mode': 'base64', 'text': '', 'base64': base64Encode(framed)},
    'settings': {
      'timeout_ms': timeoutMs,
      'follow_redirects': false,
      'max_redirects': 0,
      'http_version': transport.wireName,
      'verify_tls': true,
      'cookies': true,
    },
  });
}

class GrpcStreamController extends ChangeNotifier {
  GrpcStreamController({
    required this.send,
    required this.schema,
    required this.messageName,
    required this.url,
    required this.messageJson,
    this.metadata = const {},
    this.timeoutMs = 60000,
    this.compression = GrpcCompression.identity,
    this.transport = GrpcTransport.auto,
  });

  final Stream<ApiStreamEvent> Function(String document) send;
  final ProtoSchema schema;
  final String messageName;
  final String url;
  final String messageJson;
  final Map<String, String> metadata;
  final int timeoutMs;

  /// Outbound message compression. Inbound frames use the response
  /// `grpc-encoding` header independently.
  final GrpcCompression compression;

  /// Requested transport: auto prefers h3 when advertised, else h2.
  final GrpcTransport transport;

  final List<GrpcStreamMessage> messages = [];
  final Map<String, String> headers = {};
  final Map<String, String> trailers = {};

  StreamSubscription<ApiStreamEvent>? _subscription;
  final GrpcFrameCodec _frames = GrpcFrameCodec();
  DateTime? _startedAt;
  int? _status;
  int? _grpcStatus;
  String? _grpcMessage;
  GrpcStatusDetails? _grpcDetails;
  GrpcCompression _responseEncoding = GrpcCompression.identity;
  int _receivedBytes = 0;
  int _durationMs = 0;
  String? _protocol;
  String? _finalUrl;
  String? _error;
  bool _running = false;
  bool _done = false;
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
  int get durationMs => _durationMs;
  String? get protocol => _protocol;
  String? get finalUrl => _finalUrl;
  String? get error => _error;
  int get pendingBytes => _frames.pendingBytes;

  void start() {
    if (_running || _disposed) return;
    messages.clear();
    headers.clear();
    trailers.clear();
    _frames.reset();
    _status = null;
    _grpcStatus = null;
    _grpcMessage = null;
    _grpcDetails = null;
    _responseEncoding = GrpcCompression.identity;
    _receivedBytes = 0;
    _durationMs = 0;
    _protocol = null;
    _finalUrl = null;
    _error = null;
    _done = false;
    final String document;
    try {
      document = buildGrpcStreamDocument(
        schema: schema,
        messageName: messageName,
        url: url,
        messageJson: messageJson,
        metadata: metadata,
        timeoutMs: timeoutMs,
        compression: compression,
        transport: transport,
      );
    } on Object catch (error) {
      _error = error.toString();
      _done = true;
      _running = false;
      notifyListeners();
      return;
    }
    _startedAt = DateTime.now();
    _running = true;
    notifyListeners();
    _subscription = send(document).listen(
      _onEvent,
      onError: (Object error) {
        _error = error.toString();
        _finish();
      },
      onDone: () {
        if (!_done) _finish();
      },
      cancelOnError: false,
    );
  }

  void _onEvent(ApiStreamEvent event) {
    if (_disposed) return;
    switch (event.kind) {
      case 'headers':
        _status = event.status;
        _protocol = event.protocol.isEmpty ? null : event.protocol;
        for (final header in event.headers) {
          headers[header.name] = header.value;
        }
        if (!_applyResponseEncoding()) return;
        _refreshGrpcStatus();
      case 'data':
        _receivedBytes += event.data.length;
        if (event.data.isNotEmpty) {
          final List<GrpcFrame> frames;
          try {
            frames = _frames.addChunk(event.data);
          } on Object catch (error) {
            _error = 'Could not split gRPC frames: $error';
            _finish();
            return;
          }
          for (final frame in frames) {
            final Uint8List payload;
            try {
              payload = _decompress(frame);
            } on GrpcCompressionException catch (error) {
              _error = error.message;
              _finish();
              return;
            }
            messages.add(
              GrpcStreamMessage(
                index: messages.length,
                bytes: payload,
                compressed: frame.compressed,
                decoded: _decode(payload),
                receivedAt: DateTime.now(),
              ),
            );
          }
        }
      case 'trailers':
        for (final trailer in event.trailers) {
          trailers[trailer.name] = trailer.value;
        }
        _refreshGrpcStatus();
      case 'complete':
        if (event.status != 0) _status = event.status;
        _durationMs = event.durationMs.toInt();
        _protocol = event.protocol.isEmpty ? _protocol : event.protocol;
        _finalUrl = event.finalUrl.isEmpty ? null : event.finalUrl;
        _finish();
      case 'error':
        _error = event.error.isEmpty ? 'The stream failed.' : event.error;
        _finish();
    }
    notifyListeners();
  }

  bool _applyResponseEncoding() {
    try {
      _responseEncoding = grpcCompressionFromHeader(headers['grpc-encoding']);
      return true;
    } on GrpcCompressionException catch (error) {
      _error = error.message;
      _finish();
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

  String? _decode(Uint8List bytes) {
    try {
      final value = decodeMessage(schema, messageName, bytes);
      return const JsonEncoder.withIndent('  ').convert(value);
    } on Object catch (error) {
      return '<decode failed: $error>';
    }
  }

  void _finish() {
    _running = false;
    _done = true;
    _durationMs = _durationMs == 0 && _startedAt != null
        ? DateTime.now().difference(_startedAt!).inMilliseconds
        : _durationMs;
    notifyListeners();
  }

  Future<void> cancel() async {
    await _subscription?.cancel();
    _subscription = null;
    if (!_done) {
      _running = false;
      _done = true;
      _durationMs = _startedAt == null
          ? 0
          : DateTime.now().difference(_startedAt!).inMilliseconds;
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(_subscription?.cancel());
    _subscription = null;
    super.dispose();
  }
}

/// Best-effort JSON template for a message, used to prefill the composer.
String grpcMessageTemplate(ProtoSchema schema, String messageName) {
  final message = schema.message(messageName);
  if (message == null) return '{}';
  final value = _template(schema, message, 0, <String>{});
  return const JsonEncoder.withIndent('  ').convert(value);
}

Object? _template(
  ProtoSchema schema,
  ProtoMessage message,
  int depth,
  Set<String> visiting,
) {
  if (depth > 4 || visiting.contains(message.fullName)) return {};
  visiting.add(message.fullName);
  final result = <String, Object?>{};
  for (final field in message.fieldsByNumber.values) {
    if (field.type == 'map') {
      result[field.name] = <String, Object?>{};
      continue;
    }
    if (field.repeated) {
      result[field.name] = [];
      continue;
    }
    final enumType = schema.resolveEnum(field.type, from: message.fullName);
    if (enumType != null) {
      result[field.name] = enumType.values.keys.firstOrNull ?? 0;
      continue;
    }
    final nested = schema.resolveMessage(field.type, from: message.fullName);
    if (nested != null) {
      result[field.name] = _template(schema, nested, depth + 1, visiting);
      continue;
    }
    result[field.name] = switch (field.type) {
      'bool' => false,
      'double' || 'float' => 0.0,
      'string' => '',
      'bytes' => '',
      _ => 0,
    };
  }
  visiting.remove(message.fullName);
  return result;
}
