import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/daemon/live_capture.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';

/// Local fake for the large [CaptureClient] surface. Only the calls the live
/// model needs are implemented; anything else is a test bug.
class _FakeClient implements CaptureClient {
  final _events = StreamController<CaptureEvent>.broadcast();
  final Map<String, Uint8List> blobs = {};
  final Map<String, Object> blobErrors = {};
  final List<String> requestedBlobs = [];
  List<StoredExchange> storedExchanges = const [];

  /// When set, [blob] for [pendingBlobId] waits for this completer.
  String? pendingBlobId;
  Completer<Uint8List>? pendingBlob;

  List<Session> sessions = [
    Session(
      id: 'sess_test',
      name: 'test',
      state: SessionState.SESSION_STATE_RECORDING,
      startedAtUnixMs: Int64(1764342130000),
      requestCount: Int64(0),
      bytesCaptured: Int64(0),
    ),
  ];

  void add(CaptureEvent event) => _events.add(event);

  @override
  Future<DaemonStatus> status() async => DaemonStatus(
    proxyHost: '127.0.0.1',
    proxyPort: 8081,
    caPath: '/tmp/htk-ca.pem',
  );

  @override
  Future<Session> startSession({String name = 'desktop'}) async =>
      Session(id: 'sess_test', name: name);

  @override
  Future<Session> stopSession({String sessionId = ''}) async =>
      Session(id: sessionId.isEmpty ? 'sess_test' : sessionId);

  @override
  Future<List<Session>> listSessions({int limit = 20}) async => sessions;

  @override
  Future<SessionExchangePage> sessionExchanges(
    String sessionId, {
    int offset = 0,
    int limit = 500,
  }) async => SessionExchangePage(
    exchanges: storedExchanges,
    total: storedExchanges.length,
  );

  @override
  Stream<CaptureEvent> events({Filter? filter, String sessionId = ''}) =>
      _events.stream;

  @override
  Future<Uint8List> blob(
    String blobId, {
    int offset = 0,
    int length = 0,
  }) async {
    requestedBlobs.add(blobId);
    if (pendingBlob != null && pendingBlobId == blobId) {
      return pendingBlob!.future;
    }
    final error = blobErrors[blobId];
    if (error != null) throw error;
    final bytes = blobs[blobId];
    if (bytes == null) throw StateError('no blob $blobId');
    return bytes;
  }

  @override
  Future<PairingOffer> beginPairing({
    String deviceName = '',
    String deviceKind = '',
  }) async => PairingOffer(
    pairingId: 'pair_test',
    code: '123456',
    host: '127.0.0.1',
    port: 8091,
  );

  @override
  Future<List<PairedDevice>> listDevices() async => const [];

  @override
  Future<void> revokeDevice(String deviceId) async {}

  @override
  Future<RemoteStatus> getRemoteStatus() async =>
      RemoteStatus(listen: '0.0.0.0:8091');

  @override
  Future<RemoteStatus> setRemoteAccess({
    required bool enabled,
    String listen = '0.0.0.0:8091',
  }) async => RemoteStatus(enabled: enabled, listen: listen);

  @override
  Future<void> close() async {
    await _events.close();
  }

  @override
  Future<ReplayResult> replayExchange(
    String exchangeId, {
    List<(String, String)> headers = const [],
    List<String> removeHeaders = const [],
    Uint8List? body,
  }) => throw UnimplementedError();

  @override
  Future<ExchangeSearchPage> searchExchanges(
    String query, {
    String sessionId = '',
    String method = '',
    int statusClass = 0,
    String hostContains = '',
    String protocol = '',
    int offset = 0,
    int limit = 100,
  }) => throw UnimplementedError();

  @override
  Future<String> getSettings() => throw UnimplementedError();

  @override
  Future<String> setSettings(String json) => throw UnimplementedError();

  @override
  Future<List<WebSocketFrame>> wsFrames(
    String exchangeId, {
    int limit = 1000,
  }) => throw UnimplementedError();

  @override
  Future<WsFramePage> searchWsFrames(
    String exchangeId,
    String query, {
    int limit = 1000,
  }) => throw UnimplementedError();

  @override
  Future<WsFramePage> wsFramePage(String exchangeId, {int limit = 1000}) =>
      throw UnimplementedError();

  @override
  Future<WebSocketFrame?> sendWsFrame(
    String exchangeId, {
    required bool clientToServer,
    required int opcode,
    required Uint8List payload,
    bool fin = true,
    bool masked = false,
  }) => throw UnimplementedError();

  @override
  Future<List<WebSocketFrame>> sendWsFrames(
    String exchangeId, {
    required bool clientToServer,
    required List<WsFrameSpec> frames,
  }) => throw UnimplementedError();

  @override
  Future<SseEventPage> sseEvents(
    String exchangeId, {
    int offset = 0,
    int limit = 10000,
  }) => throw UnimplementedError();

  @override
  Future<String> getRules() => throw UnimplementedError();

  @override
  Future<String> setRules(String json) => throw UnimplementedError();

  @override
  Future<List<PausedRequest>> listPaused() => throw UnimplementedError();

  @override
  Future<void> resolvePaused(
    String id, {
    required bool continueRequest,
    List<(String, String)> headers = const [],
    Uint8List? body,
    int? status,
  }) => throw UnimplementedError();

  @override
  Future<Session> pauseSession() => throw UnimplementedError();

  @override
  Future<Session> resumeSession() => throw UnimplementedError();

  @override
  Future<Session> renameSession(String sessionId, String name) =>
      throw UnimplementedError();

  @override
  Future<void> deleteSession(String sessionId) => throw UnimplementedError();

  @override
  Future<ExportSessionResponse> exportSession(String sessionId) =>
      throw UnimplementedError();

  @override
  Future<Session> importHar(String json, {String name = ''}) =>
      throw UnimplementedError();

  @override
  Future<ApiSendResponse> sendApiRequest(String document) async =>
      ApiSendResponse(status: 200, error: '');

  @override
  Future<List<ApiCollectionDocument>> listApiCollections() async => const [];

  @override
  Future<ApiCollectionDocument> saveApiCollection(
    ApiCollectionDocument document,
  ) async => document;

  @override
  Future<void> deleteApiCollection(String id) async {}

  @override
  Future<void> clearApiCookies(String id) async {}

  @override
  Future<ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => ApiHistoryResponse();

  @override
  Future<void> clearApiHistory() async {}
}

StoredExchange _stored(
  String id, {
  String? requestBlobId,
  String? responseBlobId,
}) {
  BlobRef? ref(String? blobId) =>
      blobId == null ? null : BlobRef(blobId: blobId, size: Int64(4));
  return StoredExchange(
    id: id,
    startedAtUnixMs: Int64(1764342000000),
    method: 'POST',
    url: 'https://api.example.com/$id',
    status: 200,
    durationMs: Int64(5),
    requestBodyBytes: Int64(requestBlobId == null ? 0 : 4),
    responseBodyBytes: Int64(responseBlobId == null ? 0 : 4),
    requestBody: ref(requestBlobId),
    responseBody: ref(responseBlobId),
  );
}

CaptureEvent _started(String id) => CaptureEvent(
  sessionId: 'sess_test',
  sequence: Int64(1),
  started: ExchangeStarted(
    exchangeId: id,
    startedAtUnixMs: Int64(1764342130000),
    method: 'POST',
    url: 'https://api.example.com/live',
  ),
);

CaptureEvent _completed(
  String id, {
  String? requestBlobId,
  String? responseBlobId,
}) => CaptureEvent(
  sessionId: 'sess_test',
  sequence: Int64(2),
  completed: ExchangeCompleted(
    exchangeId: id,
    statusCode: 200,
    requestBody: requestBlobId == null
        ? null
        : BlobRef(blobId: requestBlobId, size: Int64(4)),
    responseBody: responseBlobId == null
        ? null
        : BlobRef(blobId: responseBlobId, size: Int64(4)),
  ),
);

Future<void> _pumpQueue() async {
  await Future<void>.delayed(Duration.zero);
  await Future<void>.delayed(Duration.zero);
}

void main() {
  test(
    'stored exchange exposes the request body id without fetching it',
    () async {
      final client = _FakeClient()
        ..storedExchanges = [_stored('ex_stored', requestBlobId: 'req_stored')];
      final source = LiveCaptureSource(client);
      addTearDown(source.dispose);

      await source.selectSession('sess_test');
      await source.select(0);

      expect(source.selectedHasRequestBody, isTrue);
      expect(source.selectedRequestBodyBlobId, 'req_stored');
      expect(source.selectedRequestBodyBytes, isNull);
      expect(source.selectedRequestBodyLoading, isFalse);
      expect(client.requestedBlobs, isEmpty);
    },
  );

  test('live completed event exposes the request body id', () async {
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    addTearDown(source.dispose);

    await source.start();
    client.add(_started('ex_live'));
    await _pumpQueue();
    client.add(_completed('ex_live', requestBlobId: 'req_live'));
    await _pumpQueue();

    expect(source.rows, hasLength(1));
    await source.select(0);
    expect(source.selectedHasRequestBody, isTrue);
    expect(source.selectedRequestBodyBlobId, 'req_live');
    expect(client.requestedBlobs, isEmpty);
  });

  test('loadRequestBody fetches and stores raw bytes exactly once', () async {
    final client = _FakeClient()
      ..storedExchanges = [_stored('ex_a', requestBlobId: 'req_a')]
      ..blobs['req_a'] = Uint8List.fromList([0, 1, 2, 255]);
    final source = LiveCaptureSource(client);
    addTearDown(source.dispose);

    await source.selectSession('sess_test');
    await source.select(0);
    await source.loadRequestBody();

    expect(source.selectedRequestBodyBytes, orderedEquals([0, 1, 2, 255]));
    expect(source.selectedRequestBodyLoading, isFalse);
    expect(source.selectedRequestBodyError, isNull);
    expect(client.requestedBlobs, ['req_a']);

    // Idempotent: the cached bytes mean no second RPC.
    await source.loadRequestBody();
    expect(client.requestedBlobs, ['req_a']);
  });

  test('loadRequestBody exposes loading state while in flight', () async {
    final client = _FakeClient()
      ..storedExchanges = [_stored('ex_a', requestBlobId: 'req_a')]
      ..pendingBlobId = 'req_a'
      ..pendingBlob = Completer<Uint8List>();
    final source = LiveCaptureSource(client);
    addTearDown(source.dispose);

    await source.selectSession('sess_test');
    await source.select(0);

    final load = source.loadRequestBody();
    expect(source.selectedRequestBodyLoading, isTrue);
    expect(source.selectedRequestBodyBytes, isNull);

    client.pendingBlob!.complete(Uint8List.fromList([7, 8]));
    await load;

    expect(source.selectedRequestBodyLoading, isFalse);
    expect(source.selectedRequestBodyBytes, orderedEquals([7, 8]));
  });

  test('loadRequestBody surfaces fetch errors', () async {
    final client = _FakeClient()
      ..storedExchanges = [_stored('ex_a', requestBlobId: 'req_bad')]
      ..blobErrors['req_bad'] = StateError('blob unavailable');
    final source = LiveCaptureSource(client);
    addTearDown(source.dispose);

    await source.selectSession('sess_test');
    await source.select(0);
    await source.loadRequestBody();

    expect(source.selectedRequestBodyError, contains('blob unavailable'));
    expect(source.selectedRequestBodyBytes, isNull);
    expect(source.selectedRequestBodyLoading, isFalse);
  });

  test('changing selection resets the request body state', () async {
    final client = _FakeClient()
      ..storedExchanges = [
        _stored('ex_a', requestBlobId: 'req_a'),
        _stored('ex_b', requestBlobId: 'req_b'),
      ]
      ..blobs['req_a'] = Uint8List.fromList([1])
      ..blobs['req_b'] = Uint8List.fromList([2]);
    final source = LiveCaptureSource(client);
    addTearDown(source.dispose);

    await source.selectSession('sess_test');
    await source.select(0);
    await source.loadRequestBody();
    expect(source.selectedRequestBodyBytes, orderedEquals([1]));

    await source.select(1);
    expect(source.selectedRequestBodyBytes, isNull);
    expect(source.selectedRequestBodyLoading, isFalse);
    expect(source.selectedRequestBodyError, isNull);

    // Returning to the first row starts clean rather than reusing the cache.
    await source.select(0);
    expect(source.selectedRequestBodyBytes, isNull);

    // Deselecting also drops the state.
    await source.select(-1);
    expect(source.selectedHasRequestBody, isFalse);
    expect(source.selectedRequestBodyBytes, isNull);
  });

  test('a fetch that finishes after a selection change is ignored', () async {
    final client = _FakeClient()
      ..storedExchanges = [
        _stored('ex_a', requestBlobId: 'req_a'),
        _stored('ex_b', requestBlobId: 'req_b'),
      ]
      ..pendingBlobId = 'req_a'
      ..pendingBlob = Completer<Uint8List>();
    final source = LiveCaptureSource(client);
    addTearDown(source.dispose);

    await source.selectSession('sess_test');
    await source.select(0);
    final load = source.loadRequestBody();
    expect(source.selectedRequestBodyLoading, isTrue);

    await source.select(1);
    client.pendingBlob!.complete(Uint8List.fromList([9]));
    await load;

    expect(source.selectedId, 'ex_b');
    expect(source.selectedRequestBodyBytes, isNull);
    expect(source.selectedRequestBodyLoading, isFalse);

    await source.select(0);
    expect(source.selectedRequestBodyBytes, isNull);
  });

  test(
    'select retains raw response bytes alongside the rendered body',
    () async {
      final payload = utf8.encode('{"ok":true}');
      final client = _FakeClient()
        ..storedExchanges = [_stored('ex_resp', responseBlobId: 'resp_1')]
        ..blobs['resp_1'] = Uint8List.fromList(payload);
      final source = LiveCaptureSource(client);
      addTearDown(source.dispose);

      await source.selectSession('sess_test');
      await source.select(0);

      expect(client.requestedBlobs, ['resp_1']);
      expect(source.selectedBodyBytes, orderedEquals(payload));
      // The rendered form stays unchanged for Monaco and replay.
      expect(source.selectedBody, contains('"ok": true'));
      expect(source.selectedBody, isNot(contains('\uFFFD')));
    },
  );
}
