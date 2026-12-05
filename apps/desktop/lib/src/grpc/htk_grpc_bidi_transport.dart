/// Adapter from the daemon's `BidiApiRequest` RPC to [GrpcBidiTransport].
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import '../proto/htk.pb.dart' as proto;
import 'grpc_bidi_transport.dart';
import 'grpc_compression.dart';
import 'grpc_status.dart';
import 'grpc_transport.dart';

class HtkGrpcBidiTransport implements GrpcBidiTransport {
  HtkGrpcBidiTransport({
    required this.start,
    this.timeoutMs = 60000,
    this.transport = GrpcTransport.auto,
  });

  /// Starts the daemon RPC for one request stream.
  final Stream<proto.ApiStreamEvent> Function(
    Stream<proto.ApiStreamClientMessage> messages,
  )
  start;
  final int timeoutMs;

  /// Requested transport: auto prefers h3 when advertised, else h2.
  final GrpcTransport transport;

  StreamController<proto.ApiStreamClientMessage>? _outbound;
  StreamSubscription<proto.ApiStreamEvent>? _subscription;
  StreamController<GrpcBidiEvent>? _events;
  bool _closed = false;

  @override
  Stream<GrpcBidiEvent> open({
    required String url,
    required Map<String, String> metadata,
    GrpcCompression compression = GrpcCompression.identity,
    int? timeoutMs,
  }) {
    final events = StreamController<GrpcBidiEvent>();
    final outbound = StreamController<proto.ApiStreamClientMessage>();
    _events = events;
    _outbound = outbound;
    outbound.add(
      proto.ApiStreamClientMessage(
        kind: 'open',
        document: _requestDocument(
          url,
          metadata,
          compression: compression,
          timeoutMs: timeoutMs ?? this.timeoutMs,
          transport: transport,
        ),
      ),
    );
    try {
      _subscription = start(outbound.stream).listen(
        (event) => events.add(_map(event)),
        onError: (Object error) {
          if (!events.isClosed) events.add(GrpcBidiError(error.toString()));
        },
        onDone: () {
          if (!events.isClosed) events.close();
        },
        cancelOnError: false,
      );
    } on Object catch (error) {
      events.add(GrpcBidiError('Could not start the gRPC call: $error'));
      events.close();
    }
    return events.stream;
  }

  @override
  void send(List<int> data) {
    if (_closed) return;
    _outbound?.add(
      proto.ApiStreamClientMessage(
        kind: 'data',
        data: Uint8List.fromList(data),
      ),
    );
  }

  @override
  Future<void> closeSend() async {
    if (_closed) return;
    final outbound = _outbound;
    _outbound = null;
    if (outbound != null) {
      outbound.add(proto.ApiStreamClientMessage(kind: 'close'));
      await outbound.close();
    }
  }

  @override
  Future<void> cancel() async {
    if (_closed) return;
    _closed = true;
    await _subscription?.cancel();
    _subscription = null;
    final outbound = _outbound;
    _outbound = null;
    if (outbound != null && !outbound.isClosed) await outbound.close();
    final events = _events;
    _events = null;
    if (events != null && !events.isClosed) await events.close();
  }

  String _requestDocument(
    String url,
    Map<String, String> metadata, {
    required GrpcCompression compression,
    required int timeoutMs,
    required GrpcTransport transport,
  }) {
    final uri = Uri.tryParse(url.trim());
    if (uri == null || uri.host.isEmpty) {
      throw const FormatException('Enter a valid gRPC URL.');
    }
    if (uri.scheme != 'https') {
      throw const FormatException(
        'Streaming requires an https:// URL (h2 or h3).',
      );
    }
    return jsonEncode({
      'method': 'POST',
      'url': url.trim(),
      'headers': [
        {'name': 'content-type', 'value': 'application/grpc+proto'},
        {'name': 'te', 'value': 'trailers'},
        {'name': 'grpc-encoding', 'value': compression.wireName},
        {'name': 'grpc-accept-encoding', 'value': grpcAcceptedEncodings},
        {'name': 'grpc-timeout', 'value': formatGrpcTimeout(timeoutMs)},
        for (final entry in metadata.entries)
          if (entry.key.trim().isNotEmpty)
            {'name': entry.key.trim(), 'value': entry.value.trim()},
      ],
      'body': {'mode': 'base64', 'text': '', 'base64': ''},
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

  static GrpcBidiEvent _map(proto.ApiStreamEvent event) {
    switch (event.kind) {
      case 'headers':
        return GrpcBidiHeaders(
          status: event.status,
          headers: [
            for (final header in event.headers)
              GrpcBidiHeader(header.name, header.value),
          ],
          protocol: event.protocol,
          finalUrl: event.finalUrl,
        );
      case 'data':
        return GrpcBidiData(Uint8List.fromList(event.data));
      case 'trailers':
        return GrpcBidiTrailers([
          for (final trailer in event.trailers)
            GrpcBidiHeader(trailer.name, trailer.value),
        ]);
      case 'complete':
        return GrpcBidiComplete(
          status: event.status,
          durationMs: event.durationMs.toInt(),
          protocol: event.protocol,
          finalUrl: event.finalUrl,
          redirectCount: event.redirectCount,
        );
      case 'error':
        return GrpcBidiError(event.error);
      default:
        return GrpcBidiError('Unknown stream event "${event.kind}".');
    }
  }
}
