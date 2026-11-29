import 'dart:async';
import 'dart:typed_data';

import 'package:htk_companion/src/connection/companion_client.dart';
import 'package:htk_companion/src/model/models.dart';
import 'package:htk_companion/src/pairing/pairing_gateway.dart';
import 'package:htk_companion/src/pairing/pairing_link.dart';
import 'package:htk_companion/src/proto/htk.pb.dart';
import 'package:htk_companion/src/storage/companion_store.dart';

StoredCompanion testCompanion({
  String host = '192.0.2.10',
  int port = 8091,
  String fingerprint =
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  String token = 'test-token-not-a-real-secret',
}) {
  return StoredCompanion(
    host: host,
    port: port,
    fingerprint: fingerprint,
    certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
    token: token,
    deviceId: 'device-1',
    deviceName: 'Test iPhone',
    pairedAt: DateTime.utc(2026, 11, 29, 10),
  );
}

SessionInfo testSession({
  String id = 'session-1',
  String name = 'Desktop capture',
  SessionPhase phase = SessionPhase.recording,
  int requestCount = 4,
  int bytes = 2048,
}) {
  return SessionInfo(
    id: id,
    name: name,
    startedAt: DateTime.utc(2026, 11, 29, 10),
    endedAt: null,
    phase: phase,
    requestCount: requestCount,
    bytesCaptured: bytes,
  );
}

ExchangeView testExchange({
  String id = 'exchange-1',
  String method = 'GET',
  String url = 'https://api.example.com/v1/items?limit=2',
  int status = 200,
  int responseBytes = 34,
}) {
  return ExchangeView(
    id: id,
    method: method,
    url: url,
    status: status,
    startedAt: DateTime.utc(2026, 11, 29, 10, 1, 2),
    durationMs: 128,
    requestBodyBytes: 0,
    responseBodyBytes: responseBytes,
    tls: true,
    httpVersion: 'h2',
    completed: true,
    requestHeaders: const [
      HeaderEntry(name: 'accept', value: 'application/json'),
      HeaderEntry(name: 'authorization', value: 'secret', sensitive: true),
    ],
    responseHeaders: const [
      HeaderEntry(name: 'content-type', value: 'application/json'),
    ],
    responseBody: const BodyRefInfo(blobId: 'blob-1', size: 34),
  );
}

class FakeCompanionClient implements CompanionClient {
  FakeCompanionClient({
    List<SessionInfo>? sessions,
    Map<String, ExchangePage>? pages,
    Uint8List? blobBytes,
  }) : sessions = sessions ?? [testSession()],
       pages = pages ?? {},
       blobBytes = blobBytes ?? Uint8List.fromList([123, 125]);

  List<SessionInfo> sessions;
  Map<String, ExchangePage> pages;
  Uint8List blobBytes;
  Object? listError;
  Object? exchangesError;
  Object? blobError;
  Object? pauseError;
  final StreamController<CaptureEvent> _events =
      StreamController<CaptureEvent>.broadcast();

  int listCalls = 0;
  int eventsCalls = 0;
  int pauseCalls = 0;
  int resumeCalls = 0;
  int closeCalls = 0;
  int blobCalls = 0;
  final List<String> blobRequests = [];
  bool closed = false;

  void emit(CaptureEvent event) => _events.add(event);
  void emitError(Object error) => _events.addError(error);
  Future<void> endStream() => _events.close();

  @override
  Future<List<SessionInfo>> listSessions({int limit = 50}) async {
    listCalls++;
    final error = listError;
    if (error != null) throw error;
    return sessions;
  }

  @override
  Future<ExchangePage> sessionExchanges(
    String sessionId, {
    int offset = 0,
    int limit = 200,
  }) async {
    final error = exchangesError;
    if (error != null) throw error;
    return pages[sessionId] ?? const ExchangePage(exchanges: [], total: 0);
  }

  @override
  Stream<CaptureEvent> events({
    required String sessionId,
    int fromSequence = 0,
  }) {
    eventsCalls++;
    return _events.stream;
  }

  @override
  Future<void> pauseSession(String sessionId) async {
    pauseCalls++;
    final error = pauseError;
    if (error != null) throw error;
  }

  @override
  Future<void> resumeSession(String sessionId) async {
    resumeCalls++;
  }

  @override
  Future<Uint8List> getBlobRange(
    String blobId, {
    int offset = 0,
    int length = 0,
  }) async {
    blobCalls++;
    blobRequests.add('$blobId:$offset:$length');
    final error = blobError;
    if (error != null) throw error;
    if (length > 0 && length < blobBytes.length) {
      return Uint8List.sublistView(blobBytes, 0, length);
    }
    return blobBytes;
  }

  @override
  Future<void> close() async {
    closeCalls++;
    closed = true;
    await _events.close();
  }
}

class FakePairingGateway implements PairingGateway {
  FakePairingGateway({this.result, this.error});

  StoredCompanion? result;
  Object? error;
  PairingTarget? claimedTarget;
  String? claimedDeviceName;
  String? claimedDeviceKey;
  bool closed = false;

  @override
  Future<StoredCompanion> claim(
    PairingTarget target, {
    required String deviceName,
    required String deviceKey,
  }) async {
    claimedTarget = target;
    claimedDeviceName = deviceName;
    claimedDeviceKey = deviceKey;
    final failure = error;
    if (failure != null) throw failure;
    return result ?? testCompanion();
  }

  @override
  Future<void> close() async {
    closed = true;
  }
}

PairingTarget testTarget() => PairingTarget.fromFields(
  host: '192.0.2.10',
  port: '8091',
  pairingId: 'pair-1',
  code: '123456',
  fingerprint:
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
);
