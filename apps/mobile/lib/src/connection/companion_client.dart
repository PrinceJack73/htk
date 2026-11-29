import 'dart:async';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:grpc/grpc.dart';

import '../model/models.dart';
import '../proto/htk.pb.dart' as proto;
import '../proto/htk.pbgrpc.dart' as rpc;
import '../storage/companion_store.dart';
import 'errors.dart';
import 'pinned_channel.dart';
import 'proto_mapping.dart';

/// The capture surface the companion depends on. Faked in tests.
abstract class CompanionClient {
  Future<List<SessionInfo>> listSessions({int limit = 50});
  Future<ExchangePage> sessionExchanges(
    String sessionId, {
    int offset = 0,
    int limit = 200,
  });
  Stream<proto.CaptureEvent> events({
    required String sessionId,
    int fromSequence = 0,
  });
  Future<void> pauseSession(String sessionId);
  Future<void> resumeSession(String sessionId);
  Future<Uint8List> getBlobRange(
    String blobId, {
    int offset = 0,
    int length = 0,
  });
  Future<void> close();
}

typedef CompanionClientFactory = CompanionClient Function(StoredCompanion);

CompanionClient defaultCompanionClientFactory(StoredCompanion companion) =>
    GrpcCompanionClient(companion);

/// gRPC-over-TLS client pinned to the certificate captured during pairing.
class GrpcCompanionClient implements CompanionClient {
  GrpcCompanionClient(StoredCompanion companion)
    : this._(
        companion,
        PinnedTls(
          host: companion.host,
          port: companion.port,
          fingerprint: companion.fingerprint,
          certificatePem: companion.certificatePem,
        ),
      );

  GrpcCompanionClient._(StoredCompanion companion, PinnedTls pin)
    : _token = companion.token,
      _pin = pin,
      _channel = pin.open() {
    _stub = rpc.CaptureServiceClient(_channel);
  }

  final String _token;
  final PinnedTls _pin;
  final ClientChannel _channel;
  late final rpc.CaptureServiceClient _stub;

  /// Bearer metadata for authenticated capture RPCs. Exposed for tests; the
  /// token is never logged.
  static Map<String, String> authMetadata(String token) => {
    'authorization': 'Bearer $token',
  };

  CallOptions get _options => CallOptions(
    metadata: authMetadata(_token),
    timeout: const Duration(seconds: 30),
  );

  CallOptions get _streamOptions => CallOptions(
    metadata: authMetadata(_token),
  );

  CompanionException _classify(Object error) =>
      classifyError(error, pinMismatch: _pin.sawMismatch);

  Future<T> _guard<T>(Future<T> Function() call) async {
    try {
      return await call();
    } on Object catch (error) {
      throw _classify(error);
    }
  }

  @override
  Future<List<SessionInfo>> listSessions({int limit = 50}) {
    return _guard(() async {
      final response = await _stub.listSessions(
        proto.ListSessionsRequest(limit: limit),
        options: _options,
      );
      return [for (final session in response.sessions) sessionInfoFromProto(session)];
    });
  }

  @override
  Future<ExchangePage> sessionExchanges(
    String sessionId, {
    int offset = 0,
    int limit = 200,
  }) {
    return _guard(() async {
      final response = await _stub.getSessionExchanges(
        proto.SessionExchangesRequest(
          sessionId: sessionId,
          offset: offset,
          limit: limit,
        ),
        options: _options,
      );
      return ExchangePage(
        exchanges: [
          for (final exchange in response.exchanges)
            exchangeViewFromStored(exchange),
        ],
        total: response.total.toInt(),
      );
    });
  }

  @override
  Stream<proto.CaptureEvent> events({
    required String sessionId,
    int fromSequence = 0,
  }) {
    final stream = _stub.streamEvents(
      proto.StreamEventsRequest(
        sessionId: sessionId,
        fromSequence: Int64(fromSequence),
      ),
      options: _streamOptions,
    );
    return stream.transform(
      StreamTransformer<proto.CaptureEvent, proto.CaptureEvent>.fromHandlers(
        handleError: (Object error, StackTrace stack, EventSink<proto.CaptureEvent> sink) {
          sink.addError(_classify(error), stack);
          sink.close();
        },
      ),
    );
  }

  @override
  Future<void> pauseSession(String sessionId) {
    return _guard(() async {
      await _stub.pauseSession(
        proto.SessionControlRequest(sessionId: sessionId),
        options: _options,
      );
    });
  }

  @override
  Future<void> resumeSession(String sessionId) {
    return _guard(() async {
      await _stub.resumeSession(
        proto.SessionControlRequest(sessionId: sessionId),
        options: _options,
      );
    });
  }

  @override
  Future<Uint8List> getBlobRange(
    String blobId, {
    int offset = 0,
    int length = 0,
  }) {
    return _guard(() async {
      final chunk = await _stub.getBlobRange(
        proto.GetBlobRangeRequest(
          blobId: blobId,
          offset: Int64(offset),
          length: Int64(length),
        ),
        options: _options,
      );
      return Uint8List.fromList(chunk.data);
    });
  }

  @override
  Future<void> close() async {
    await _channel.shutdown();
  }
}
