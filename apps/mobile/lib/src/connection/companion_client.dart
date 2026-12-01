import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:grpc/grpc.dart';

import '../capture/proxy_tunnel.dart';
import '../model/models.dart';
import '../proto/htk.pb.dart' as proto;
import '../proto/htk.pbgrpc.dart' as rpc;
import '../model/stored_companion.dart';
import 'errors.dart';
import 'grpc_proxy_tunnel.dart';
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

  /// Searches stored exchanges, optionally scoped to one [sessionId].
  Future<ExchangePage> searchExchanges(
    String query, {
    String sessionId = '',
    String method = '',
    int statusClass = 0,
    String hostContains = '',
    int offset = 0,
    int limit = 100,
  });

  /// Builds a HAR for [sessionId] and returns the complete document bytes.
  Future<Uint8List> exportSession(String sessionId);

  /// Opens one raw proxy-byte tunnel over the authenticated TLS connection.
  Future<ProxyTunnel> openProxyTunnel();

  /// Fetches the desktop CA certificate as PEM for user-CA installation.
  Future<String> getCaCertificatePem();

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

  CallOptions get _streamOptions => CallOptions(metadata: authMetadata(_token));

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
      return [
        for (final session in response.sessions) sessionInfoFromProto(session),
      ];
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
        handleError:
            (
              Object error,
              StackTrace stack,
              EventSink<proto.CaptureEvent> sink,
            ) {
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
  Future<ExchangePage> searchExchanges(
    String query, {
    String sessionId = '',
    String method = '',
    int statusClass = 0,
    String hostContains = '',
    int offset = 0,
    int limit = 100,
  }) {
    return _guard(() async {
      final response = await _stub.searchExchanges(
        proto.SearchExchangesRequest(
          query: query,
          sessionId: sessionId,
          method: method,
          statusClass: statusClass,
          hostContains: hostContains,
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
  Future<Uint8List> exportSession(String sessionId) {
    return _guard(() async {
      final response = await _stub.exportSession(
        proto.ExportSessionRequest(
          sessionId: sessionId,
          format: proto.ExportFormat.EXPORT_FORMAT_HAR,
        ),
        options: _options,
      );
      if (response.blobId.isEmpty) {
        throw const CompanionException(
          CompanionFailure.protocol,
          'The desktop did not return a HAR export.',
        );
      }
      return getBlobRange(response.blobId, length: response.size.toInt());
    });
  }

  @override
  Future<ProxyTunnel> openProxyTunnel() async {
    return GrpcProxyTunnel(
      startCall: (request) =>
          _stub.proxyTunnel(request, options: _streamOptions),
      classify: _classify,
    );
  }

  @override
  Future<String> getCaCertificatePem() {
    return _guard(() async {
      final certificate = await _stub.getCaCertificate(
        proto.Empty(),
        options: _options,
      );
      final pem = utf8.decode(certificate.pem, allowMalformed: false).trim();
      if (!pem.contains('-----BEGIN CERTIFICATE-----') ||
          !pem.contains('-----END CERTIFICATE-----')) {
        throw const CompanionException(
          CompanionFailure.protocol,
          'The desktop returned an invalid CA certificate.',
        );
      }
      return pem;
    });
  }

  @override
  Future<void> close() async {
    await _channel.shutdown();
  }
}
