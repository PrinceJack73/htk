import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/selectable_text.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/main.dart';
import 'package:htk_desktop/screens/capture_row.dart';
import 'package:htk_desktop/screens/frame_composer.dart';
import 'package:htk_desktop/screens/live_capture_screen.dart';
import 'package:htk_desktop/src/app_version.dart';
import 'package:htk_desktop/src/daemon/daemon_launcher.dart';
import 'package:htk_desktop/src/daemon/daemon_supervisor.dart';
import 'package:htk_desktop/screens/paused_overlay.dart';
import 'package:htk_desktop/screens/rules_overlay.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/daemon/live_capture.dart';
import 'package:htk_desktop/src/editor/monaco_pane.dart';
import 'package:htk_desktop/src/platform/app_shell.dart';
import 'package:htk_desktop/src/platform/macos_system.dart';
import 'package:htk_desktop/src/annotations/annotation_store.dart';
import 'package:htk_desktop/src/auth/cookie_jar.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_hook.dart';
import 'package:htk_desktop/src/plugins/plugin_store.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';
import 'package:htk_desktop/src/rules/mock_model.dart';
import 'package:htk_desktop/src/rules/pause_condition_store.dart';
import 'package:htk_desktop/src/rules/rules_model.dart';
import 'package:htk_desktop/src/ui/appearance.dart';
import 'package:htk_desktop/src/ui/capture_filter.dart';

class _FakeClient implements CaptureClient {
  final controller = StreamController<CaptureEvent>.broadcast();
  String? requestedBlob;
  final List<String> requestedBlobs = [];
  final Map<String, Uint8List> blobs = {};
  final Map<String, Object> blobErrors = {};
  bool paused = false;
  String? lastReplayId;
  Uint8List? lastReplayBody;
  List<(String, String)> lastReplayHeaders = const [];
  List<String> lastReplayRemoveHeaders = const [];
  List<StoredExchange> storedExchanges = const [];

  /// When true, [sessionExchanges] honours offset/limit; the default returns
  /// the whole fixture so older tests can seed large lists directly.
  bool paginateSessions = false;
  final List<int> sessionOffsets = [];

  /// Fired once from [sessionExchanges], before the page returns. Lets a test
  /// emit a live event while the initial page is in flight.
  Future<void> Function()? beforeSessionExchanges;
  int statusFailures = 0;
  int statusCalls = 0;
  int startSessionCalls = 0;
  int stopSessionCalls = 0;
  String? lastStoppedSessionId;
  Object? stopSessionError;
  Completer<void>? startGate;
  List<StoredExchange> searchResults = const [];
  String? lastSearchQuery;
  String? lastSearchMethod;
  int? lastSearchStatusClass;
  String? lastSearchHostContains;
  String? lastSearchSessionId;
  int lastSearchOffset = 0;
  int lastSearchLimit = 0;
  String settingsJson =
      '{"max_sessions":50,"max_session_exchanges":20000,'
      '"max_frame_payload_bytes":1048576,'
      '"max_exchange_payload_bytes":33554432,'
      '"pause_timeout_secs":120,"h3_listen":"127.0.0.1:8443",'
      '"upstream_cas":[],"max_body_bytes":1048576}';
  String? lastSettingsJson;
  Object? settingsError;
  Object? searchError;
  List<WebSocketFrame> wsFramesResult = const [];
  List<WebSocketFrame> wsSearchResult = const [];
  List<SseEvent> sseEventsResult = const [];
  String? lastSseExchangeId;
  int sseEventsCalls = 0;
  Object? sseEventsError;
  String? lastWsSearchQuery;
  int wsSearchCalls = 0;
  bool wsTunnelLive = false;
  int wsMaxPayloadBytes = defaultMaxFramePayloadBytes;
  String rulesJson = '{"rules": []}';
  String? lastRulesJson;
  List<ApiCollectionDocument> apiCollections = const [];
  String? lastApiSendDocument;
  ApiSendResponse apiSendResponse = ApiSendResponse(status: 200);
  List<ApiHistoryEntry> apiHistoryEntries = const [];
  List<PausedRequest> pausedRequests = const [];
  int listPausedCalls = 0;
  String? lastResolvedPauseId;
  bool? lastResolveContinue;
  final List<String> resolvedPauseIds = [];
  bool removePausedOnResolve = false;
  List<(String, String)> lastResolveHeaders = const [];
  Uint8List? lastResolveBody;
  String? lastRenamedId;
  String? lastRenamedName;
  String? lastDeletedId;
  final List<String> deletedIds = [];
  String? lastExportedId;
  String? lastImportedHar;
  String? lastImportedName;
  Uint8List exportBytes = Uint8List.fromList(
    utf8.encode('{"log":{"version":"1.2","entries":[]}}'),
  );
  List<Session> sessions = [
    Session(
      id: 'sess_test',
      name: 'test',
      state: SessionState.SESSION_STATE_RECORDING,
      startedAtUnixMs: Int64(1764342130000),
      requestCount: Int64(1),
      bytesCaptured: Int64(16),
    ),
  ];
  int? lastResolveStatus;

  @override
  Future<Session> startSession({String name = 'desktop'}) async {
    final gate = startGate;
    if (gate != null) await gate.future;
    startSessionCalls++;
    if (startSessionCalls == 1) {
      final index = sessions.indexWhere((session) => session.id == 'sess_test');
      if (index >= 0) {
        // The seeded session stands in for the daemon's recording session;
        // keep its fixture name so existing picker tests stay stable.
        return sessions[index].clone();
      }
    }
    final id = 'sess_test_$startSessionCalls';
    final started = Session(
      id: id,
      name: name,
      state: SessionState.SESSION_STATE_RECORDING,
      startedAtUnixMs: Int64(1764342130000 + startSessionCalls * 1000),
    );
    sessions = [
      for (final session in sessions)
        session.endedAtUnixMs == 0
            ? (session.clone()
                ..state = SessionState.SESSION_STATE_CLOSED
                ..endedAtUnixMs = Int64(1764342190000))
            : session,
      started,
    ];
    return started;
  }

  @override
  Future<Session> stopSession({String sessionId = ''}) async {
    stopSessionCalls++;
    lastStoppedSessionId = sessionId;
    final failure = stopSessionError;
    if (failure != null) throw failure;
    final index = sessions.indexWhere((session) => session.id == sessionId);
    if (index < 0) throw StateError('unknown session');
    final closed = sessions[index].clone()
      ..state = SessionState.SESSION_STATE_CLOSED
      ..endedAtUnixMs = Int64(1764342190000);
    paused = false;
    sessions = [...sessions]..[index] = closed;
    return closed;
  }

  @override
  Future<DaemonStatus> status() async {
    statusCalls++;
    if (statusFailures > 0) {
      statusFailures--;
      throw StateError('daemon offline');
    }
    return DaemonStatus(
      proxyHost: '127.0.0.1',
      proxyPort: 8081,
      caPath: '/tmp/htk-ca.pem',
      h3Address: '127.0.0.1:8443',
    );
  }

  @override
  Future<ReplayResult> replayExchange(
    String exchangeId, {
    List<(String, String)> headers = const [],
    List<String> removeHeaders = const [],
    Uint8List? body,
  }) async {
    lastReplayId = exchangeId;
    lastReplayBody = body;
    lastReplayHeaders = headers;
    lastReplayRemoveHeaders = removeHeaders;
    return ReplayResult(
      completed: ExchangeCompleted(
        exchangeId: exchangeId,
        statusCode: 200,
        responseBodyBytes: Int64(2),
        timing: Timing(ttfbMs: 5),
      ),
      trailers: [Header(name: 'grpc-status', value: '0')],
    );
  }

  @override
  Future<List<Session>> listSessions({int limit = 20}) async => sessions;

  @override
  Future<SessionExchangePage> sessionExchanges(
    String sessionId, {
    int offset = 0,
    int limit = 500,
  }) async {
    sessionOffsets.add(offset);
    final hook = beforeSessionExchanges;
    if (hook != null) {
      beforeSessionExchanges = null;
      await hook();
    }
    if (!paginateSessions) {
      return SessionExchangePage(
        exchanges: storedExchanges,
        total: storedExchanges.length,
      );
    }
    final total = storedExchanges.length;
    final end = (total - offset).clamp(0, total);
    final start = (total - offset - limit).clamp(0, end);
    return SessionExchangePage(
      exchanges: storedExchanges.sublist(start, end),
      total: total,
    );
  }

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
  }) async {
    lastSearchQuery = query;
    lastSearchMethod = method;
    lastSearchStatusClass = statusClass;
    lastSearchHostContains = hostContains;
    lastSearchSessionId = sessionId;
    lastSearchOffset = offset;
    lastSearchLimit = limit;
    if (searchError != null) throw searchError!;
    final start = offset.clamp(0, searchResults.length);
    final end = (offset + limit).clamp(start, searchResults.length);
    return ExchangeSearchPage(
      exchanges: searchResults.sublist(start, end),
      total: searchResults.length,
    );
  }

  @override
  Future<String> getSettings() async {
    if (settingsError != null) throw settingsError!;
    return settingsJson;
  }

  @override
  Future<String> setSettings(String json) async {
    if (settingsError != null) throw settingsError!;
    lastSettingsJson = json;
    settingsJson = json;
    return json;
  }

  @override
  Future<String> getRules() async => rulesJson;

  @override
  Future<String> setRules(String json) async {
    lastRulesJson = json;
    rulesJson = json;
    return json;
  }

  @override
  Future<List<PausedRequest>> listPaused() async {
    listPausedCalls++;
    return pausedRequests;
  }

  @override
  Future<void> resolvePaused(
    String id, {
    required bool continueRequest,
    List<(String, String)> headers = const [],
    Uint8List? body,
    int? status,
  }) async {
    lastResolvedPauseId = id;
    lastResolveContinue = continueRequest;
    lastResolveHeaders = headers;
    lastResolveBody = body;
    lastResolveStatus = status;
    resolvedPauseIds.add(id);
    if (removePausedOnResolve) {
      pausedRequests = [
        for (final request in pausedRequests)
          if (request.id != id) request,
      ];
    }
  }

  @override
  Future<List<WebSocketFrame>> wsFrames(
    String exchangeId, {
    int limit = 1000,
  }) async => wsFramesResult;

  @override
  Future<WsFramePage> searchWsFrames(
    String exchangeId,
    String query, {
    int limit = 1000,
  }) async {
    lastWsSearchQuery = query;
    wsSearchCalls++;
    return WsFramePage(
      frames: wsSearchResult,
      total: wsFramesResult.length,
      matched: wsSearchResult.length,
      live: wsTunnelLive,
      maxPayloadBytes: wsMaxPayloadBytes,
    );
  }

  @override
  Future<WsFramePage> wsFramePage(
    String exchangeId, {
    int limit = 1000,
  }) async => WsFramePage(
    frames: wsFramesResult,
    total: wsFramesResult.length,
    matched: wsFramesResult.length,
    live: wsTunnelLive,
    maxPayloadBytes: wsMaxPayloadBytes,
  );

  /// Recorded injections, in call order.
  final List<FrameDraft> sentFrames = [];
  Object? sendFrameError;
  WebSocketFrame? sendFrameResult;
  List<WsFrameSpec>? sentFragments;
  List<WebSocketFrame> sendFrameResults = const [];

  @override
  Future<List<WebSocketFrame>> sendWsFrames(
    String exchangeId, {
    required bool clientToServer,
    required List<WsFrameSpec> frames,
  }) async {
    sentFragments = frames;
    final error = sendFrameError;
    if (error != null) throw error;
    return sendFrameResults;
  }

  @override
  Future<WebSocketFrame?> sendWsFrame(
    String exchangeId, {
    required bool clientToServer,
    required int opcode,
    required Uint8List payload,
    bool fin = true,
    bool masked = false,
  }) async {
    sentFrames.add(
      FrameDraft(
        clientToServer: clientToServer,
        opcode: opcode,
        payload: payload,
        fin: fin,
        masked: masked,
      ),
    );
    final error = sendFrameError;
    if (error != null) throw error;
    return sendFrameResult;
  }

  @override
  Future<SseEventPage> sseEvents(
    String exchangeId, {
    int offset = 0,
    int limit = 10000,
  }) async {
    lastSseExchangeId = exchangeId;
    sseEventsCalls++;
    final error = sseEventsError;
    if (error != null) throw error;
    return SseEventPage(events: sseEventsResult, total: sseEventsResult.length);
  }

  @override
  Future<Session> pauseSession() async {
    paused = true;
    return Session(id: 'sess_test');
  }

  @override
  Future<Session> resumeSession() async {
    paused = false;
    return Session(id: 'sess_test');
  }

  @override
  Future<Session> renameSession(String sessionId, String name) async {
    lastRenamedId = sessionId;
    lastRenamedName = name;
    final index = sessions.indexWhere((session) => session.id == sessionId);
    if (index < 0) throw StateError('unknown session');
    sessions = [
      for (final session in sessions)
        session.id == sessionId ? (session.clone()..name = name) : session,
    ];
    return sessions[index];
  }

  @override
  Future<void> deleteSession(String sessionId) async {
    lastDeletedId = sessionId;
    deletedIds.add(sessionId);
    sessions = sessions.where((session) => session.id != sessionId).toList();
  }

  @override
  Future<ExportSessionResponse> exportSession(String sessionId) async {
    lastExportedId = sessionId;
    return ExportSessionResponse(
      blobId: 'har_blob',
      size: Int64(exportBytes.length),
    );
  }

  @override
  Future<Session> importHar(String json, {String name = ''}) async {
    lastImportedHar = json;
    lastImportedName = name;
    return Session(
      id: 'sess_imported',
      name: name.isEmpty ? 'HAR import' : name,
      state: SessionState.SESSION_STATE_CLOSED,
      requestCount: Int64(1),
    );
  }

  @override
  Future<ApiSendResponse> sendApiRequest(String document) async {
    lastApiSendDocument = document;
    return apiSendResponse;
  }

  @override
  Future<List<ApiCollectionDocument>> listApiCollections() async =>
      apiCollections;

  @override
  Future<ApiCollectionDocument> saveApiCollection(
    ApiCollectionDocument document,
  ) async {
    final next = [...apiCollections];
    final index = next.indexWhere((item) => item.id == document.id);
    if (index < 0) {
      next.add(document);
    } else {
      next[index] = document;
    }
    apiCollections = next;
    return document;
  }

  @override
  Future<void> deleteApiCollection(String id) async {
    apiCollections = apiCollections.where((item) => item.id != id).toList();
  }

  @override
  Future<void> clearApiCookies(String id) async {}

  @override
  Future<ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => ApiHistoryResponse(
    entries: apiHistoryEntries.skip(offset).take(limit).toList(),
    total: apiHistoryEntries.length,
  );

  @override
  Future<void> clearApiHistory() async {
    apiHistoryEntries = const [];
  }

  @override
  Stream<CaptureEvent> events({Filter? filter, String sessionId = ''}) =>
      controller.stream;

  @override
  Future<Uint8List> blob(
    String blobId, {
    int offset = 0,
    int length = 0,
  }) async {
    requestedBlob = blobId;
    requestedBlobs.add(blobId);
    final error = blobErrors[blobId];
    if (error != null) throw error;
    final stored = blobs[blobId];
    if (stored != null) return stored;
    if (blobId == 'har_blob') return exportBytes;
    return Uint8List.fromList(utf8.encode('{"ok":true,"id":1}'));
  }

  @override
  Future<PairingOffer> beginPairing({
    String deviceName = '',
    String deviceKind = '',
  }) async {
    beginPairingCalls++;
    return PairingOffer(
      pairingId: 'pair_test',
      code: '123456',
      host: '127.0.0.1',
      port: 8091,
    );
  }

  @override
  Future<List<PairedDevice>> listDevices() async => const [];

  @override
  Future<void> revokeDevice(String deviceId) async {}

  @override
  Future<RemoteStatus> getRemoteStatus() async => remoteStatus;

  @override
  Future<RemoteStatus> setRemoteAccess({
    required bool enabled,
    String listen = '0.0.0.0:8091',
  }) async {
    remoteStatus = RemoteStatus(
      enabled: enabled,
      listen: listen,
      certificateFingerprint: remoteStatus.certificateFingerprint,
    );
    return remoteStatus;
  }

  int beginPairingCalls = 0;
  RemoteStatus remoteStatus = RemoteStatus(listen: '0.0.0.0:8091');

  @override
  Future<void> close() async {
    await controller.close();
  }
}

/// Shell transport that records Dart→native calls and can inject menu actions.
class _FakeShellTransport implements AppShellTransport {
  final List<String> calls = [];
  final List<Object?> arguments = [];
  Future<Object?> Function(MethodCall call)? handler;
  bool launchAtLogin = false;
  bool menuBarMode = false;
  bool closeToTray = false;

  @override
  Future<Object?> invokeMethod(String method, [Object? arguments]) async {
    calls.add(method);
    this.arguments.add(arguments);
    final enabled = arguments is Map ? arguments['enabled'] : null;
    if (method == 'setLaunchAtLogin' && enabled is bool) {
      launchAtLogin = enabled;
    }
    if (method == 'setMenuBarMode' && enabled is bool) menuBarMode = enabled;
    if (method == 'setCloseToTray' && enabled is bool) {
      closeToTray = enabled;
    }
    if (method == 'init' || method.startsWith('set')) {
      return {
        'available': true,
        'launchAtLogin': launchAtLogin,
        'launchAtLoginSupported': true,
        'menuBarMode': menuBarMode,
        'closeToTray': closeToTray,
        // Native starts with no capture state; Dart mirrors it after connect.
        'recording': false,
        'paused': 0,
        'systemProxy': false,
      };
    }
    return null;
  }

  @override
  void setMethodCallHandler(
    Future<Object?> Function(MethodCall call)? handler,
  ) {
    this.handler = handler;
  }

  Future<void> emit(String action) async {
    await handler?.call(MethodCall('action', action));
  }
}

class _FakeSystem implements SystemIntegration {
  bool proxyEnabled = false;
  bool trusted = false;

  @override
  Future<String?> primaryService() async => 'Wi-Fi';

  @override
  Future<ProxyStatus> proxyStatus(String service) async =>
      ProxyStatus(enabled: proxyEnabled, host: '127.0.0.1', port: 8081);

  @override
  Future<bool> isCaTrusted(String caPath) async => trusted;

  @override
  Future<void> setProxy({
    required String service,
    required String host,
    required int port,
    required bool enabled,
  }) async {
    proxyEnabled = enabled;
  }

  @override
  Future<void> setCaTrust({
    required String caPath,
    required bool trusted,
  }) async {
    this.trusted = trusted;
  }
}

CaptureEvent _started(
  String id,
  String method,
  String url, {
  String httpVersion = 'HTTP/1.1',
  String parentExchangeId = '',
}) => CaptureEvent(
  sessionId: 'sess_test',
  sequence: Int64(1),
  started: ExchangeStarted(
    exchangeId: id,
    startedAtUnixMs: Int64(1764342130000),
    method: method,
    url: url,
    httpVersion: httpVersion,
    tls: url.startsWith('https'),
    parentExchangeId: parentExchangeId,
  ),
);

CaptureEvent _headers(
  String id,
  int status, {
  List<Header>? requestHeaders,
  List<Header>? responseHeaders,
}) => CaptureEvent(
  sessionId: 'sess_test',
  sequence: Int64(2),
  headers: ExchangeHeaders(
    exchangeId: id,
    statusCode: status,
    requestHeaders:
        requestHeaders ??
        [
          Header(name: 'accept', value: '*/*'),
          Header(name: 'x-trace', value: 'abc'),
        ],
    responseHeaders:
        responseHeaders ??
        [Header(name: 'content-type', value: 'application/json')],
  ),
);

CaptureEvent _completed(
  String id,
  int status,
  int bytes,
  String blobId, {
  List<Header> trailers = const [],
  List<Header> requestTrailers = const [],
  String? requestBlobId,
}) => CaptureEvent(
  sessionId: 'sess_test',
  sequence: Int64(3),
  completed: ExchangeCompleted(
    exchangeId: id,
    statusCode: status,
    responseBodyBytes: Int64(bytes),
    timing: Timing(ttfbMs: 42),
    responseBody: BlobRef(blobId: blobId, size: Int64(bytes)),
    requestBody: requestBlobId == null
        ? null
        : BlobRef(blobId: requestBlobId, size: Int64(1)),
    requestTrailers: requestTrailers,
    trailers: trailers,
  ),
);

WebSocketFrame _wsFrame(
  int sequence, {
  required bool clientToServer,
  required int opcode,
  required List<int> preview,
  int? payloadSize,
  int? messageFirstSequence,
  int? messageBytes,
  bool reassembled = false,
}) => WebSocketFrame(
  sequence: Int64(sequence),
  clientToServer: clientToServer,
  opcode: opcode,
  length: Int64(preview.length),
  preview: Uint8List.fromList(preview),
  truncated: false,
  payloadSize: Int64(payloadSize ?? preview.length),
  messageFirstSequence: Int64(messageFirstSequence ?? sequence),
  messageBytes: Int64(messageBytes ?? (payloadSize ?? preview.length)),
  reassembled: reassembled,
);

void _addWsExchange(_FakeClient client, String id, String url) {
  client.controller.add(_started(id, 'GET', url));
  client.controller.add(
    CaptureEvent(
      sessionId: 'sess_test',
      sequence: Int64(2),
      headers: ExchangeHeaders(
        exchangeId: id,
        statusCode: 101,
        requestHeaders: [Header(name: 'upgrade', value: 'websocket')],
        responseHeaders: [Header(name: 'upgrade', value: 'websocket')],
      ),
    ),
  );
  client.controller.add(_completed(id, 101, 0, ''));
}

Future<void> _pumpQueue() async {
  await Future<void>.delayed(Duration.zero);
  await Future<void>.delayed(Duration.zero);
}

/// Meta/Ctrl+key shortcut used by palette tests declared before the local
/// `sendCommand` helper near the end of `main`.
Future<void> _sendKeyCommand(
  WidgetTester tester,
  LogicalKeyboardKey key,
) async {
  await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
  await tester.sendKeyDownEvent(key);
  await tester.sendKeyUpEvent(key);
  await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
  await tester.pump();
}

Widget _liveScreen(
  LiveCaptureSource source, {
  _FakeSystem? system,
  String? viewsPath,
  String? diagnosticsDirectory,
  String? appLogPath,
  String? shareDirectory,
  String? pluginExportDirectory,
  String? mocksPath,
  MockStore? mockStore,
  AnnotationStore? annotationStore,
  CookieJarStore? cookieJarStore,
  PluginStore? pluginStore,
  PluginHookRunner Function()? pluginHookRunnerFactory,
  PauseConditionStore? pauseConditionStore,
  MonacoController? bodyController,
  AppShell? appShell,
  DaemonSupervisor? supervisor,
  AppearanceController? appearance,
  Future<LiveCaptureSource> Function()? connect,
}) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1440, 900)),
      child: LiveCaptureScreen(
        connect: connect ?? () async => source,
        system: system ?? _FakeSystem(),
        monacoEnabled: false,
        bodyController: bodyController,
        viewsPath: viewsPath,
        diagnosticsDirectory: diagnosticsDirectory,
        appLogPath: appLogPath,
        shareDirectory: shareDirectory,
        pluginExportDirectory: pluginExportDirectory,
        mocksPath: mocksPath,
        mockStore: mockStore,
        annotationStore: annotationStore,
        cookieJarStore: cookieJarStore ?? _MemoryCookieJarStore(),
        pluginStore: pluginStore,
        pluginHookRunnerFactory: pluginHookRunnerFactory,
        pauseConditionStore:
            pauseConditionStore ?? _MemoryPauseConditionStore(),
        appShell: appShell,
        daemonSupervisor: supervisor,
        appearance: appearance,
      ),
    ),
  ),
);

class _MemoryPauseConditionStore extends PauseConditionStore {
  _MemoryPauseConditionStore()
    : super(path: '/tmp/htk-memory-pause-conditions.json');

  Map<String, PauseConditions> saved = {};

  @override
  Future<Map<String, PauseConditions>> load() async => {
    for (final entry in saved.entries) entry.key: entry.value.copy(),
  };

  @override
  Future<void> save(Map<String, PauseConditions> conditions) async {
    saved = {
      for (final entry in conditions.entries) entry.key: entry.value.copy(),
    };
  }
}

class _MemoryAnnotationStore extends AnnotationStore {
  _MemoryAnnotationStore() : super(path: '/tmp/htk-memory-annotations.json');

  Map<String, ExchangeAnnotation> saved = {};

  @override
  Future<Map<String, ExchangeAnnotation>> load() async => Map.of(saved);

  @override
  Future<void> save(Map<String, ExchangeAnnotation> annotations) async {
    saved = Map.of(annotations);
  }
}

class _MemoryCookieJarStore extends CookieJarStore {
  _MemoryCookieJarStore([List<JarCookie> initial = const []])
    : saved = List.of(initial),
      super(path: '/tmp/htk-memory-cookies.json');

  List<JarCookie> saved;

  @override
  Future<List<JarCookie>> load() async => List.of(saved);

  @override
  Future<void> save(List<JarCookie> cookies) async {
    saved = List.of(cookies);
  }
}

class _MemoryMockStore extends MockStore {
  _MemoryMockStore() : super(path: '/tmp/htk-memory-mocks.json');

  List<MockEntry> saved = [];

  @override
  Future<List<MockEntry>> load() async => List.of(saved);

  @override
  Future<void> save(List<MockEntry> mocks) async {
    saved = List.of(mocks);
  }
}

class _MemoryPluginStore extends PluginStore {
  _MemoryPluginStore([List<Plugin> initial = const []])
    : saved = List.of(initial),
      super(path: '/tmp/htk-memory-plugins.json');

  List<Plugin> saved;

  @override
  Future<List<Plugin>> load() async => List.of(saved);

  @override
  Future<void> save(List<Plugin> plugins) async {
    saved = List.of(plugins);
  }
}

class _FakePluginRunner extends PluginHookRunner {
  _FakePluginRunner(this.result);

  final HookRunResult result;
  HookRunRequest? lastRequest;
  int calls = 0;

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) async {
    calls++;
    lastRequest = request;
    return result;
  }
}

class _FakeSink implements IOSink {
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

/// Daemon process stand-in for the cold-start supervisor test.
class _FakeDaemonProcess implements Process {
  _FakeDaemonProcess(this.pid);

  @override
  final int pid;
  final Completer<int> _exit = Completer<int>();

  @override
  Stream<List<int>> get stdout => const Stream<List<int>>.empty();

  @override
  Stream<List<int>> get stderr => const Stream<List<int>>.empty();

  @override
  IOSink get stdin => _FakeSink();

  @override
  Future<int> get exitCode => _exit.future;

  @override
  bool kill([ProcessSignal signal = ProcessSignal.sigterm]) {
    if (!_exit.isCompleted) _exit.complete(0);
    return true;
  }
}

/// Supervisor stand-in for the restart action: records calls and can hold a
/// restart open so the busy state is observable.
class _FakeSupervisor extends DaemonSupervisor {
  _FakeSupervisor({
    required String logPath,
    this.result = const DaemonRestartResult(
      restarted: true,
      owned: true,
      message: 'Daemon restarted.',
    ),
  }) : super(
         environment: const {'HOME': '/tmp/htk-fake'},
         home: '/tmp/htk-fake',
         logPath: logPath,
       );

  DaemonRestartResult result;
  Completer<DaemonRestartResult>? pending;
  int restarts = 0;
  String? version = '0.6.3';

  @override
  bool get owned => true;

  @override
  int? get pid => 4242;

  @override
  DaemonOwnership get ownership => DaemonOwnership.owned;

  @override
  Future<DaemonRestartResult> restart({String? host, int? port}) {
    restarts++;
    final pending = this.pending;
    if (pending != null) return pending.future;
    return Future<DaemonRestartResult>.value(result);
  }

  @override
  Future<String?> daemonVersion() async => version;
}

/// Editable Monaco controller stand-in: the WebView is unavailable in widget
/// tests, but replay still reads the same controller interface.
class _FakeMonacoController extends MonacoController {
  _FakeMonacoController([this.value = '']);

  String value;

  @override
  Future<String> getValue() async => value;

  @override
  Future<void> setValue(String text) async => value = text;
}

Future<void> _pumpLive(
  WidgetTester tester,
  LiveCaptureSource source, {
  MonacoController? bodyController,
  String? shareDirectory,
  String? pluginExportDirectory,
  String? mocksPath,
  MockStore? mockStore,
  AnnotationStore? annotationStore,
  CookieJarStore? cookieJarStore,
  PluginStore? pluginStore,
  PluginHookRunner Function()? pluginHookRunnerFactory,
}) async {
  tester.view.physicalSize = const Size(1440, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    _liveScreen(
      source,
      bodyController: bodyController,
      shareDirectory: shareDirectory,
      pluginExportDirectory: pluginExportDirectory,
      mocksPath: mocksPath,
      mockStore: mockStore,
      annotationStore: annotationStore,
      cookieJarStore: cookieJarStore,
      pluginStore: pluginStore,
      pluginHookRunnerFactory: pluginHookRunnerFactory,
    ),
  );
  await tester.pump();
  await tester.pump();
}

Future<void> _openRow(WidgetTester tester) async {
  await tester.tap(find.textContaining('api.example.com').last);
  await tester.pump();
  await tester.pump();
}

StoredExchange _filterExchange(
  String id,
  String method,
  String url,
  int status,
) => StoredExchange(
  id: id,
  startedAtUnixMs: Int64(1764342000000),
  method: method,
  url: url,
  status: status,
  durationMs: Int64(12),
  responseBodyBytes: Int64(5),
  requestHeaders: [Header(name: 'accept', value: '*/*')],
  responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
);

List<StoredExchange> _filterRows() => [
  _filterExchange('ex_items', 'GET', 'https://api.example.com/items', 200),
  _filterExchange('ex_orders', 'POST', 'https://api.example.com/orders', 500),
  _filterExchange('ex_health', 'GET', 'https://other.test/health', 404),
];

Session _historicalSession() => Session(
  id: 'sess_old',
  name: 'old work',
  state: SessionState.SESSION_STATE_CLOSED,
  startedAtUnixMs: Int64(1764250000000),
  endedAtUnixMs: Int64(1764250100000),
  requestCount: Int64(3),
  bytesCaptured: Int64(42),
);

List<StoredExchange> _storedRows(int count) => [
  for (var i = 0; i < count; i++)
    StoredExchange(
      id: 'ex_$i',
      startedAtUnixMs: Int64(1764342000000 + i * 1000),
      method: 'GET',
      url: 'https://api.example.com/item/$i',
      status: 200,
      durationMs: Int64(12),
      responseBodyBytes: Int64(5),
      requestHeaders: [Header(name: 'accept', value: '*/*')],
      responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
    ),
];

/// Mixed methods/statuses so the 50k list exercises filtering and selection.
List<StoredExchange> _perfStoredRows(int count) => [
  for (var i = 0; i < count; i++)
    StoredExchange(
      id: 'ex_$i',
      startedAtUnixMs: Int64(1764342000000 + i * 1000),
      method: i % 10 == 0 ? 'POST' : 'GET',
      url: 'https://api.example.com/item/$i',
      status: i % 10 == 0 ? 500 : 200,
      durationMs: Int64(12),
      responseBodyBytes: Int64(5),
      requestHeaders: [Header(name: 'accept', value: '*/*')],
      responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
    ),
];

PausedRequest _pausedRequest(String id) => PausedRequest(
  id: id,
  method: 'POST',
  url: 'https://api.test/$id',
  headers: [Header(name: 'x-original', value: '1')],
  body: Uint8List.fromList(utf8.encode('original')),
  bodyBytes: Int64(8),
  ruleName: 'pause',
);

void main() {
  test('maps daemon events onto rows and fetches the body', () async {
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    expect(source.connected, isTrue);
    expect(source.sessionId, 'sess_test');

    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/v1/items?x=1'),
    );
    await _pumpQueue();
    expect(source.rows, hasLength(1));
    expect(source.rows.single.host, 'api.example.com');
    expect(source.rows.single.path, '/v1/items?x=1');
    expect(source.rows.single.status, 0);

    client.controller.add(_headers('ex_1', 200));
    await _pumpQueue();
    expect(source.rows.single.status, 200);
    expect(
      source.rows.single.responseHeaders['content-type'],
      'application/json',
    );

    client.controller.add(_completed('ex_1', 200, 16, 'blob_1'));
    await _pumpQueue();
    expect(source.rows.single.durationMs, 42);
    expect(source.rows.single.size, '16 B');

    await source.select(0);
    expect(client.requestedBlob, 'blob_1');
    expect(source.selectedBody, contains('"ok": true'));
    expect(source.selectedExchange?.responseBody, contains('"id": 1'));

    await source.pause();
    expect(source.recording, isFalse);
    expect(client.paused, isTrue);
    await source.resume();
    expect(source.recording, isTrue);
    expect(client.paused, isFalse);

    source.dispose();
  });

  test(
    'does not lose a live event captured during the initial page load',
    () async {
      final client = _FakeClient()..storedExchanges = _storedRows(1);
      client.beforeSessionExchanges = () async {
        client.controller.add(
          _started('ex_gap', 'GET', 'https://api.example.com/gap'),
        );
        await Future<void>.delayed(Duration.zero);
      };
      final source = LiveCaptureSource(client);
      addTearDown(source.dispose);

      await source.start();

      expect(source.rows, hasLength(2));
      expect(source.rows.first.path, '/item/0');
      expect(source.rows.last.path, '/gap');
    },
  );

  test('exposes live frame state and forwards injected frames', () async {
    final client = _FakeClient()
      ..wsFramesResult = [
        WebSocketFrame(
          sequence: Int64(0),
          clientToServer: true,
          opcode: 1,
          preview: utf8.encode('hi'),
        ),
      ]
      ..wsTunnelLive = true
      ..wsMaxPayloadBytes = 4096;
    final source = LiveCaptureSource(client);
    await source.start();

    final page = await source.frames('ex_ws');
    expect(page.live, isTrue);
    expect(page.maxPayloadBytes, 4096);
    expect(page.frames, hasLength(1));

    final captured = WebSocketFrame(sequence: Int64(9), injected: true);
    client.sendFrameResult = captured;
    final sent = await source.sendFrame(
      'ex_ws',
      clientToServer: false,
      opcode: 2,
      payload: Uint8List.fromList([1, 2]),
    );
    expect(identical(sent, captured), isTrue);
    final draft = client.sentFrames.single;
    expect(draft.clientToServer, isFalse);
    expect(draft.opcode, 2);
    expect(draft.payload, [1, 2]);
    expect(draft.fin, isTrue);

    // Fragmented drafts go through SendWebSocketFrames and return the
    // message-start frame.
    final start = WebSocketFrame(sequence: Int64(10), injected: true);
    client.sendFrameResults = [start, WebSocketFrame(sequence: Int64(11))];
    final first = await source.sendFrame(
      'ex_ws',
      clientToServer: true,
      opcode: 1,
      payload: Uint8List.fromList(utf8.encode('hello')),
      fragments: [
        WsFrameSpec(opcode: 1, payload: Uint8List.fromList([104]), fin: false),
        WsFrameSpec(opcode: 0, payload: Uint8List.fromList([105]), fin: true),
      ],
    );
    expect(identical(first, start), isTrue);
    expect(client.sentFragments, hasLength(2));
    expect(client.sentFragments!.last.opcode, 0);

    source.dispose();
  });

  test('coalesces a burst of live events into one notification', () async {
    final client = _FakeClient();
    // A long window makes the burst deterministic: the only notification is
    // the leading microtask flush.
    final source = LiveCaptureSource(
      client,
      notificationWindow: const Duration(minutes: 1),
    );
    await source.start();

    var notifications = 0;
    source.addListener(() => notifications++);

    for (var i = 0; i < 250; i++) {
      client.controller.add(
        _started('ex_burst_$i', 'GET', 'https://a.test/$i'),
      );
    }
    await _pumpQueue();

    expect(source.rows, hasLength(250));
    expect(notifications, 1);

    // Events inside the same window stay pending until the window or an
    // explicit flush, so a steady stream is coalesced too.
    client.controller.add(_started('ex_late', 'GET', 'https://a.test/late'));
    await _pumpQueue();
    expect(source.rows, hasLength(251));
    expect(notifications, 1);

    source.flushPendingNotifications();
    expect(notifications, 2);

    // Nothing is left to flush.
    source.flushPendingNotifications();
    expect(notifications, 2);

    source.dispose();
  });

  test('dispose cancels a pending coalesced notification', () async {
    final client = _FakeClient();
    final source = LiveCaptureSource(
      client,
      notificationWindow: const Duration(milliseconds: 5),
    );
    await source.start();

    var notifications = 0;
    source.addListener(() => notifications++);
    client.controller.add(_started('ex_pending', 'GET', 'https://a.test/x'));
    await _pumpQueue();
    final afterLeadingFlush = notifications;
    source.dispose();

    // The window timer is cancelled; the closed stream cannot deliver more.
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(notifications, afterLeadingFlush);
  });

  test('loads stored exchanges and exposes the active session', () async {
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_stored',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://stored.example/a',
          status: 200,
          httpVersion: 'h2',
          trailers: [Header(name: 'grpc-status', value: '0')],
          durationMs: Int64(12),
          responseBodyBytes: Int64(5),
          requestHeaders: [Header(name: 'accept', value: '*/*')],
          responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    expect(source.sessions, hasLength(1));
    expect(source.activeSessionId, 'sess_test');
    expect(source.canControl, isTrue);
    expect(source.stateLabel, 'recording');
    expect(source.rows, hasLength(1));
    expect(source.rows.single.host, 'stored.example');
    expect(source.rows.single.status, 200);
    expect(source.rows.single.protocol, 'h2');
    expect(source.rows.single.trailers['grpc-status'], '0');

    await source.selectSession('sess_test');
    expect(source.rows, hasLength(1));

    source.dispose();
  });

  test('stops the active session and keeps its rows visible', () async {
    final client = _FakeClient()..storedExchanges = _storedRows(2);
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_live', 'GET', 'https://api.example.com/live'),
    );
    await _pumpQueue();
    expect(source.rows, hasLength(3));

    final selected = source.sessionId;
    await source.stopSession();

    expect(client.stopSessionCalls, 1);
    expect(client.lastStoppedSessionId, selected);
    expect(source.activeSessionId, isNull);
    expect(source.recording, isFalse);
    expect(source.sessionId, selected);
    expect(source.rows, hasLength(3));
    expect(source.stateLabel, 'closed');

    // The subscription was cancelled: a later event cannot add a row.
    client.controller.add(
      _started('ex_after', 'GET', 'https://api.example.com/after'),
    );
    await _pumpQueue();
    expect(source.rows, hasLength(3));

    // Stopping again is a no-op rather than a daemon error.
    await source.stopSession();
    expect(client.stopSessionCalls, 1);
    expect(source.error, isNull);

    source.dispose();
  });

  test('a failed stop keeps the active session attached', () async {
    final client = _FakeClient()..stopSessionError = StateError('stop failed');
    final source = LiveCaptureSource(client);
    await source.start();

    await source.stopSession();

    expect(source.activeSessionId, 'sess_test');
    expect(source.recording, isTrue);
    expect(source.error, contains('stop failed'));
    client.controller.add(
      _started('ex_still', 'GET', 'https://api.example.com/still'),
    );
    await _pumpQueue();
    expect(source.rows, hasLength(1));

    source.dispose();
  });

  test(
    'newSession stops the old session and attaches to the new one',
    () async {
      final client = _FakeClient()..storedExchanges = _storedRows(2);
      final source = LiveCaptureSource(client);
      await source.start();
      expect(source.activeSessionId, 'sess_test');

      await source.newSession(name: 'fresh');

      expect(client.stopSessionCalls, 1);
      expect(client.lastStoppedSessionId, 'sess_test');
      expect(client.startSessionCalls, 2);
      expect(source.activeSessionId, 'sess_test_2');
      expect(source.sessionId, 'sess_test_2');
      expect(source.recording, isTrue);
      expect(source.canControl, isTrue);
      expect(source.sessionBusy, isFalse);
      expect(
        source.sessions.map((session) => session.id),
        contains('sess_test_2'),
      );
      expect(source.rows, hasLength(2));

      client.controller.add(
        _started('ex_new', 'GET', 'https://api.example.com/new'),
      );
      await _pumpQueue();
      expect(source.rows, hasLength(3));
      expect(source.sessionId, 'sess_test_2');

      source.dispose();
    },
  );

  test('newSession starts directly when no session is recording', () async {
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    await source.stopSession();
    expect(client.stopSessionCalls, 1);

    await source.newSession();

    expect(client.stopSessionCalls, 1);
    expect(client.startSessionCalls, 2);
    expect(source.activeSessionId, 'sess_test_2');
    expect(source.recording, isTrue);

    source.dispose();
  });

  test(
    'newSession ignores overlapping attempts while a start is in flight',
    () async {
      final client = _FakeClient();
      final source = LiveCaptureSource(client);
      await source.start();

      final gate = Completer<void>();
      client.startGate = gate;
      final first = source.newSession(name: 'one');
      final second = source.newSession(name: 'two');
      await _pumpQueue();
      expect(source.sessionBusy, isTrue);
      expect(client.startSessionCalls, 1);

      gate.complete();
      await first;
      await second;

      expect(client.startSessionCalls, 2);
      expect(source.activeSessionId, 'sess_test_2');
      expect(source.recording, isTrue);

      client.startGate = null;
      source.dispose();
    },
  );

  test('a failed stop leaves no new session half-started', () async {
    final client = _FakeClient()..stopSessionError = StateError('stop failed');
    final source = LiveCaptureSource(client);
    await source.start();

    await source.newSession();

    expect(client.startSessionCalls, 1);
    expect(source.activeSessionId, 'sess_test');
    expect(source.recording, isTrue);
    expect(source.error, contains('stop failed'));

    source.dispose();
  });

  test(
    'renames sessions and deleting the selected one returns to active',
    () async {
      final client = _FakeClient();
      client.sessions = [...client.sessions, _historicalSession()];
      final source = LiveCaptureSource(client);
      await source.start();
      expect(source.activeSessionId, 'sess_test');

      await source.selectSession('sess_old');
      expect(source.sessionId, 'sess_old');
      expect(source.canControl, isFalse);

      await source.renameSession('sess_old', '  renamed work  ');
      expect(client.lastRenamedId, 'sess_old');
      expect(client.lastRenamedName, 'renamed work');
      expect(
        source.sessions.firstWhere((s) => s.id == 'sess_old').name,
        'renamed work',
      );

      await source.deleteSession('sess_old');
      expect(client.lastDeletedId, 'sess_old');
      expect(source.sessions.map((s) => s.id), ['sess_test']);
      expect(source.sessionId, 'sess_test');
      expect(source.canControl, isTrue);

      source.dispose();
    },
  );

  test('exports a HAR into the injected directory', () async {
    final dir = Directory.systemTemp.createTempSync('htk-har-test-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final client = _FakeClient();
    final source = LiveCaptureSource(client, exportDirectory: dir.path);
    await source.start();

    final path = await source.exportHar('sess_test', name: 'My API: test/run');
    expect(client.lastExportedId, 'sess_test');
    expect(path, '${dir.path}${Platform.pathSeparator}htk-my-api-test-run.har');
    expect(File(path).readAsStringSync(), utf8.decode(client.exportBytes));

    source.dispose();
  });

  testWidgets('a single live event is visible after pumping', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    // Keep the window open so only the leading microtask flush can make the
    // row visible; this is the "single event must still show up" guarantee.
    final source = LiveCaptureSource(
      client,
      notificationWindow: const Duration(minutes: 1),
    );
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    client.controller.add(
      _started('ex_single', 'GET', 'https://api.example.com/single'),
    );
    await tester.pump();
    await tester.pump();

    expect(find.textContaining('api.example.com/single'), findsOneWidget);
    expect(find.text('1 requests'), findsWidgets);
  });

  testWidgets('50k live rows stay virtualised through filter and selection', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final stopwatch = Stopwatch()..start();
    final client = _FakeClient()..storedExchanges = _perfStoredRows(50000);
    final source = LiveCaptureSource(client);
    await source.start();
    expect(source.rows, hasLength(50000));

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    int builtRows() =>
        find.byType(CaptureRow, skipOffstage: false).evaluate().length;

    expect(builtRows(), lessThan(200));
    expect(find.text('50000 / 50000'), findsOneWidget);

    // Method filter: one pass over 50k rows, still only a viewport of widgets.
    await tester.tap(find.byKey(const ValueKey('filter-method-post')));
    await tester.pump();
    expect(find.text('5000 / 50000'), findsOneWidget);
    expect(builtRows(), lessThan(200));

    // Selection works on a filtered projection and keeps the source index.
    await tester.tap(find.textContaining('/item/0').first);
    await tester.pump();
    await tester.pump();
    expect(source.selected, 0);
    expect(find.text('No request selected'), findsNothing);

    // A filter that hides the selected row clears the selection.
    await tester.tap(find.byKey(const ValueKey('filter-method-get')));
    await tester.pump();
    await tester.pump();
    expect(source.selected, -1);
    expect(find.text('No request selected'), findsOneWidget);

    // Clearing restores the full 50k list; a jump to the end builds the last
    // row without materialising the 49,999 rows above it.
    await tester.tap(find.byKey(const ValueKey('capture-filter-clear')));
    await tester.pump();
    final scrollable = find.descendant(
      of: find.byKey(const ValueKey('capture-list')),
      matching: find.byType(Scrollable),
    );
    final state = tester.state<ScrollableState>(scrollable.first);
    state.position.jumpTo(state.position.maxScrollExtent);
    await tester.pump();
    expect(find.textContaining('/item/49999'), findsOneWidget);
    expect(builtRows(), lessThan(200));

    stopwatch.stop();
    expect(stopwatch.elapsed, lessThan(const Duration(seconds: 5)));
  });

  testWidgets('shares a redacted report and saves it without secrets', (
    tester,
  ) async {
    final dir = Directory.systemTemp.createTempSync('htk-share-widget-');
    addTearDown(() => dir.deleteSync(recursive: true));

    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_share',
          startedAtUnixMs: Int64(1764342000000),
          method: 'POST',
          url: 'https://api.example.com/items?token=query-secret',
          status: 500,
          durationMs: Int64(12),
          responseBodyBytes: Int64(39),
          requestHeaders: [
            Header(name: 'authorization', value: 'Bearer header-secret'),
            Header(name: 'content-type', value: 'application/json'),
          ],
          responseHeaders: [
            Header(name: 'content-type', value: 'application/json'),
            Header(name: 'set-cookie', value: 'session=response-secret'),
          ],
          responseBody: BlobRef(blobId: 'blob_share', size: Int64(39)),
        ),
      ];
    client.blobs['blob_share'] = Uint8List.fromList(
      utf8.encode('{"ok":true,"token":"response-token-secret"}'),
    );
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source, shareDirectory: dir.path);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();
    final shareButton = find.byKey(const ValueKey('share-report'));
    await tester.ensureVisible(shareButton);
    await tester.tap(shareButton);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('share-report-preview')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('share-report-save')));
    await tester.pump();
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 100)),
    );
    await tester.pump();

    final files = dir.listSync().whereType<File>().toList();
    expect(files, hasLength(1));
    final text = files.single.readAsStringSync();
    expect(text, contains('# HTK request report'));
    expect(text, contains('[redacted]'));
    expect(text, isNot(contains('header-secret')));
    expect(text, isNot(contains('query-secret')));
    expect(text, isNot(contains('response-secret')));
    expect(text, isNot(contains('response-token-secret')));
  }, timeout: const Timeout(Duration(seconds: 30)));

  testWidgets('copies a request as a Python snippet with its body', (
    tester,
  ) async {
    final messenger = tester.binding.defaultBinaryMessenger;
    final clipboardCalls = <MethodCall>[];
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') clipboardCalls.add(call);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_copy',
          startedAtUnixMs: Int64(1764342000000),
          method: 'POST',
          url: 'https://api.example.com/items',
          status: 201,
          durationMs: Int64(12),
          requestBodyBytes: Int64(11),
          requestHeaders: [
            Header(name: 'content-type', value: 'application/json'),
          ],
          responseHeaders: [
            Header(name: 'content-type', value: 'application/json'),
          ],
          requestBody: BlobRef(blobId: 'req_copy', size: Int64(11)),
          responseBody: BlobRef(blobId: 'blob_copy', size: Int64(11)),
        ),
      ];
    client.blobs['req_copy'] = Uint8List.fromList(utf8.encode('{"x":"y"}'));
    client.blobs['blob_copy'] = Uint8List.fromList(utf8.encode('{"ok":true}'));
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();
    final copyAs = find.byKey(const ValueKey('copy-as'));
    await tester.ensureVisible(copyAs);
    await tester.tap(copyAs);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('snippet-preview')), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey('snippet-format-pythonRequests')),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('snippet-copy')));
    await tester.pump();

    expect(clipboardCalls, hasLength(1));
    final text = clipboardCalls.single.arguments['text'] as String;
    expect(text, contains('import requests'));
    expect(text, contains('requests.request('));
    expect(text, contains('https://api.example.com/items'));
    expect(text, contains('data='));
    expect(text, contains('x'));
  });

  testWidgets('explains a captured failure locally without secrets', (
    tester,
  ) async {
    final messenger = tester.binding.defaultBinaryMessenger;
    final clipboardCalls = <MethodCall>[];
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') clipboardCalls.add(call);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_explain',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/items',
          status: 500,
          durationMs: Int64(42),
          responseBodyBytes: Int64(18),
          requestHeaders: [
            Header(name: 'authorization', value: 'Bearer secret-token'),
            Header(name: 'content-type', value: 'application/json'),
          ],
          responseHeaders: [
            Header(name: 'content-type', value: 'application/json'),
          ],
          responseBody: BlobRef(blobId: 'blob_explain', size: Int64(18)),
        ),
      ];
    client.blobs['blob_explain'] = Uint8List.fromList(
      utf8.encode('{"error":"boom"}'),
    );
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();

    final explain = find.byKey(const ValueKey('explain-exchange'));
    await tester.ensureVisible(explain);
    await tester.tap(explain);
    await tester.pump();

    expect(find.byKey(const ValueKey('explain-dialog')), findsOneWidget);
    expect(find.text('Server error (500)'), findsWidgets);
    expect(find.textContaining('value not shown'), findsWidgets);

    await tester.tap(find.byKey(const ValueKey('explain-copy')));
    await tester.pump();

    expect(clipboardCalls, hasLength(1));
    final text = clipboardCalls.single.arguments['text'] as String;
    expect(text, contains('HTK local explanation'));
    expect(text, contains('Server error (500)'));
    expect(text, isNot(contains('secret-token')));

    await tester.tap(find.byKey(const ValueKey('explain-close')));
    await tester.pump();
    expect(find.byKey(const ValueKey('explain-dialog')), findsNothing);
  });

  testWidgets('overview shows the timing bar and diagnosis', (tester) async {
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_timeline',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/broken',
          status: 500,
          durationMs: Int64(42),
          responseBodyBytes: Int64(11),
          responseHeaders: [
            Header(name: 'content-type', value: 'application/json'),
          ],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();

    expect(find.text('Timeline'), findsOneWidget);
    expect(find.text('42 ms total'), findsOneWidget);
    expect(find.text('Total 42 ms'), findsOneWidget);
    expect(find.text('Diagnosis'), findsOneWidget);
    expect(find.text('Server error (500)'), findsOneWidget);
  });

  testWidgets('compares the selected response with the previous match', (
    tester,
  ) async {
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_old',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/items',
          status: 500,
          durationMs: Int64(30),
          responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
          responseBody: BlobRef(blobId: 'blob_old', size: Int64(7)),
        ),
        StoredExchange(
          id: 'ex_new',
          startedAtUnixMs: Int64(1764342001000),
          method: 'GET',
          url: 'https://api.example.com/items',
          status: 200,
          durationMs: Int64(12),
          responseHeaders: [
            Header(name: 'content-type', value: 'application/json'),
          ],
          responseBody: BlobRef(blobId: 'blob_new', size: Int64(7)),
        ),
      ];
    client.blobs['blob_old'] = Uint8List.fromList(utf8.encode('old'));
    client.blobs['blob_new'] = Uint8List.fromList(utf8.encode('new'));
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();
    final compare = find.byKey(const ValueKey('response-compare'));
    await tester.ensureVisible(compare);
    await tester.tap(compare);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    final preview = tester.widget<HtkSelectableText>(
      find.byKey(const ValueKey('response-diff-preview')),
    );
    expect(preview.text, contains('Status: 500 -> 200'));
    expect(preview.text, contains('-old'));
    expect(preview.text, contains('+new'));
  });

  testWidgets('opens the OpenAPI contract dialog', (tester) async {
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_contract',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/items',
          status: 200,
          durationMs: Int64(12),
          responseHeaders: [
            Header(name: 'content-type', value: 'application/json'),
          ],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();
    final contract = find.byKey(const ValueKey('openapi-contract'));
    await tester.ensureVisible(contract);
    await tester.tap(contract);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('contract-source')), findsOneWidget);
    expect(find.text('OpenAPI contract'), findsOneWidget);
  });

  testWidgets('creates a mock from the selected response and applies it', (
    tester,
  ) async {
    final store = _MemoryMockStore();
    final client = _FakeClient()
      ..rulesJson = '{"rules":[{"id":"hand","name":"Hand","host":"api.test"}]}'
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_mock',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/items?x=1',
          status: 200,
          durationMs: Int64(12),
          responseHeaders: [
            Header(name: 'content-type', value: 'application/json'),
            Header(name: 'content-length', value: '11'),
          ],
          responseBody: BlobRef(blobId: 'blob_mock', size: Int64(11)),
        ),
      ];
    client.blobs['blob_mock'] = Uint8List.fromList(utf8.encode('{"ok":true}'));
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source, mockStore: store);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();
    final mock = find.byKey(const ValueKey('mock-response'));
    await tester.ensureVisible(mock);
    await tester.tap(mock);
    await tester.pump();
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 200)),
    );
    await tester.pump();

    expect(store.saved, hasLength(1));
    expect(
      store.saved.single.name,
      contains('Mock GET api.example.com/items?x=1'),
    );
    expect(store.saved.single.status, 200);

    final rules = client.lastRulesJson ?? '';
    expect(rules, contains('"hand"'));
    expect(rules, contains('mock:'));
    expect(rules, contains('/items'));
    expect(rules, contains('ok'));
    expect(store.saved.single.body, '{"ok":true}');
  });

  testWidgets('shows JWT claims and session cookies in Overview', (
    tester,
  ) async {
    String b64(Map<String, dynamic> value) =>
        base64Url.encode(utf8.encode(jsonEncode(value))).replaceAll('=', '');
    final jwt =
        '${b64({'alg': 'HS256', 'typ': 'JWT'})}.'
        '${b64({'iss': 'https://auth.test', 'sub': 'user-1', 'scope': 'read', 'exp': 4102444800})}.'
        'signature';
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_jwt',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/me',
          status: 200,
          durationMs: Int64(12),
          requestHeaders: [
            Header(name: 'authorization', value: 'Bearer $jwt'),
            Header(name: 'cookie', value: 'theme=dark'),
          ],
          responseHeaders: [
            Header(
              name: 'set-cookie',
              value: 'sid=abc; Secure; HttpOnly; SameSite=Lax',
            ),
          ],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();

    final view = find.byKey(const ValueKey('jwt-view'));
    await tester.ensureVisible(view);
    expect(find.text('JWT'), findsOneWidget);
    expect(find.text('theme'), findsOneWidget);
    expect(find.text('sid'), findsOneWidget);
    expect(find.textContaining('Secure'), findsWidgets);

    await tester.tap(view);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('jwt-claims')), findsOneWidget);
    expect(find.textContaining('user-1'), findsWidgets);
  });

  testWidgets('cookie jar opens from Session and imports both cookie sides', (
    tester,
  ) async {
    final jar = _MemoryCookieJarStore();
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_cookie_jar',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/me',
          status: 200,
          durationMs: Int64(12),
          requestHeaders: [Header(name: 'cookie', value: 'theme=dark')],
          responseHeaders: [
            Header(
              name: 'set-cookie',
              value: 'sid=abc; Path=/; Secure; HttpOnly',
            ),
          ],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source, cookieJarStore: jar);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();

    final button = find.byKey(const ValueKey('session-cookie-jar'));
    await tester.ensureVisible(button);
    await tester.tap(button);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('cookie-jar-close')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('cookie-jar-import-request')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('cookie-jar-import-response')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('cookie-jar-import-request')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(jar.saved.map((cookie) => cookie.name), contains('theme'));

    await tester.tap(find.byKey(const ValueKey('cookie-jar-import-response')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final sid = jar.saved.firstWhere((cookie) => cookie.name == 'sid');
    expect(sid.value, 'abc');
    expect(sid.secure, isTrue);
    expect(sid.httpOnly, isTrue);

    await tester.tap(find.byKey(const ValueKey('cookie-jar-close')));
    await tester.pump();
    expect(find.byKey(const ValueKey('cookie-jar-close')), findsNothing);
  });

  testWidgets('the command palette opens the cookie jar for the selection', (
    tester,
  ) async {
    final jar = _MemoryCookieJarStore([
      JarCookie(host: 'api.example.com', name: 'jarred', value: '1'),
    ]);
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_cookie_palette',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/me',
          status: 200,
          durationMs: Int64(12),
          requestHeaders: [Header(name: 'cookie', value: 'theme=dark')],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source, cookieJarStore: jar);
    await _openRow(tester);
    await _sendKeyCommand(tester, LogicalKeyboardKey.keyK);

    final search = find.byKey(const ValueKey('command-palette-search'));
    await tester.enterText(search, 'cookie');
    await tester.pump();
    expect(
      find.byKey(const ValueKey('palette-action-cookie-jar')),
      findsOneWidget,
    );
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('cookie-jar-close')), findsOneWidget);
    expect(find.text('jarred'), findsOneWidget);
    final host = tester.widget<Text>(
      find.byKey(const ValueKey('cookie-jar-host')),
    );
    expect(host.data, 'api.example.com');
  });

  testWidgets('palette runs an enabled exchange plugin on the selection', (
    tester,
  ) async {
    final plugins = _MemoryPluginStore([
      const Plugin(
        id: 'summarize',
        name: 'Summarize',
        description: 'Returns a fixed marker',
        source: 'async function hook(input) { return "hook-ok"; }',
      ),
    ]);
    final runner = _FakePluginRunner(const HookRunResult.success('hook-ok'));
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_plugin_palette',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/me',
          status: 200,
          durationMs: Int64(12),
          requestHeaders: [
            Header(name: 'authorization', value: 'Bearer top-secret'),
            Header(name: 'cookie', value: 'sid=top-secret'),
            Header(name: 'accept', value: '*/*'),
          ],
          responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(
      tester,
      source,
      pluginStore: plugins,
      pluginHookRunnerFactory: () => runner,
    );
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();
    await _sendKeyCommand(tester, LogicalKeyboardKey.keyK);

    final search = find.byKey(const ValueKey('command-palette-search'));
    await tester.enterText(search, 'run plugin');
    await tester.pump();
    expect(
      find.byKey(const ValueKey('palette-action-plugins-run')),
      findsOneWidget,
    );
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('plugin-run-dialog')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('plugin-run-option-summarize')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('plugin-run-start')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(runner.calls, 1);
    expect(runner.lastRequest!.hook, 'exchange');
    final headers =
        ((runner.lastRequest!.input['exchange'] as Map)['request']
                as Map)['headers']
            as Map;
    expect(headers['authorization'], '[redacted]');
    expect(headers['cookie'], '[redacted]');
    expect(headers['accept'], '*/*');
    expect(find.byKey(const ValueKey('plugin-run-output')), findsOneWidget);
    expect(find.text('hook-ok'), findsOneWidget);

    // The same dialog is reachable from the selected exchange's action row.
    await tester.tap(find.byKey(const ValueKey('plugin-run-close')));
    await tester.pump();
    await tester.ensureVisible(find.byKey(const ValueKey('run-plugin')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('run-plugin')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('plugin-run-dialog')), findsOneWidget);
  });

  testWidgets('palette and overview open a local-only plugin view', (
    tester,
  ) async {
    final plugins = _MemoryPluginStore([
      const Plugin(
        id: 'preview',
        name: 'Preview marker',
        description: 'Renders a fixed local preview',
        hooks: ['view'],
        source: 'async function hook(input) { return "view-ok"; }',
      ),
    ]);
    final runner = _FakePluginRunner(const HookRunResult.success('view-ok'));
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_plugin_view',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/me',
          status: 200,
          durationMs: Int64(12),
          requestHeaders: [
            Header(name: 'authorization', value: 'Bearer top-secret'),
            Header(name: 'accept', value: '*/*'),
          ],
          responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(
      tester,
      source,
      pluginStore: plugins,
      pluginHookRunnerFactory: () => runner,
    );
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();
    await _sendKeyCommand(tester, LogicalKeyboardKey.keyK);

    final search = find.byKey(const ValueKey('command-palette-search'));
    await tester.enterText(search, 'view plugin');
    await tester.pump();
    expect(
      find.byKey(const ValueKey('palette-action-plugins-view')),
      findsOneWidget,
    );
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('plugin-view-dialog')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('plugin-view-option-preview')),
      findsOneWidget,
    );
    expect(runner.calls, 1);
    expect(runner.lastRequest!.hook, 'view');
    expect(runner.lastRequest!.input['hook'], 'view');
    final headers =
        ((runner.lastRequest!.input['exchange'] as Map)['request']
                as Map)['headers']
            as Map;
    expect(headers['authorization'], '[redacted]');
    expect(headers['accept'], '*/*');
    expect(
      find.byKey(const ValueKey('plugin-view-local-note')),
      findsOneWidget,
    );
    expect(find.textContaining('Local-only'), findsWidgets);
    expect(find.byKey(const ValueKey('plugin-view-output')), findsOneWidget);
    expect(find.text('view-ok'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('plugin-view-close')));
    await tester.pump();
    await tester.ensureVisible(find.byKey(const ValueKey('view-plugin')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('view-plugin')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('plugin-view-dialog')), findsOneWidget);
    expect(runner.calls, 2);
  });

  testWidgets('palette and overview export the selection with a plugin', (
    tester,
  ) async {
    final directory = Directory.systemTemp.createTempSync('htk-plugin-export');
    addTearDown(() {
      if (directory.existsSync()) directory.deleteSync(recursive: true);
    });
    final plugins = _MemoryPluginStore([
      const Plugin(
        id: 'writer',
        name: 'Markdown writer',
        description: 'Writes a local report',
        hooks: ['export'],
        source: 'async function hook(input) { return "# Report"; }',
      ),
    ]);
    final runner = _FakePluginRunner(
      const HookRunResult.success('# Report\n\n- one'),
    );
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_plugin_export',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/me',
          status: 200,
          durationMs: Int64(12),
          requestHeaders: [
            Header(name: 'authorization', value: 'Bearer top-secret'),
            Header(name: 'accept', value: '*/*'),
          ],
          responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(
      tester,
      source,
      pluginStore: plugins,
      pluginHookRunnerFactory: () => runner,
      pluginExportDirectory: directory.path,
    );
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();
    await _sendKeyCommand(tester, LogicalKeyboardKey.keyK);

    final search = find.byKey(const ValueKey('command-palette-search'));
    await tester.enterText(search, 'export plugin');
    await tester.pump();
    expect(
      find.byKey(const ValueKey('palette-action-plugins-export')),
      findsOneWidget,
    );
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('plugin-export-dialog')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('plugin-export-option-writer')),
      findsOneWidget,
    );
    expect(runner.calls, 0);
    expect(directory.listSync(), isEmpty);

    await tester.tap(find.byKey(const ValueKey('plugin-export-run')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(runner.calls, 1);
    expect(runner.lastRequest!.hook, 'export');
    expect(runner.lastRequest!.input['hook'], 'export');
    final headers =
        ((runner.lastRequest!.input['exchange'] as Map)['request']
                as Map)['headers']
            as Map;
    expect(headers['authorization'], '[redacted]');
    expect(headers['accept'], '*/*');
    expect(find.byKey(const ValueKey('plugin-export-output')), findsOneWidget);
    expect(find.textContaining('# Report'), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('plugin-export-filename')),
      'report',
    );
    await tester.tap(find.byKey(const ValueKey('plugin-export-save')));
    await tester.pump();
    final files = directory.listSync().whereType<File>().toList();
    expect(files, hasLength(1));
    expect(files.single.path, endsWith('report.md'));
    expect(files.single.readAsStringSync(), '# Report\n\n- one');

    await tester.tap(find.byKey(const ValueKey('plugin-export-close')));
    await tester.pump();
    await tester.ensureVisible(find.byKey(const ValueKey('export-plugin')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('export-plugin')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('plugin-export-dialog')), findsOneWidget);
  });

  testWidgets('saves per-request notes and tags', (tester) async {
    final store = _MemoryAnnotationStore();
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_notes',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/notes',
          status: 200,
          durationMs: Int64(12),
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source, annotationStore: store);
    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();

    await tester.enterText(
      find.byKey(const ValueKey('notes-note')),
      'Retry looks flaky',
    );
    await tester.enterText(
      find.byKey(const ValueKey('notes-tags')),
      'bug, auth bug',
    );
    final save = find.byKey(const ValueKey('notes-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pump();
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 100)),
    );
    await tester.pump();

    expect(store.saved, hasLength(1));
    final annotation = store.saved.values.single;
    expect(annotation.note, 'Retry looks flaky');
    expect(annotation.tags, ['bug', 'auth']);
  });

  testWidgets('renames, exports and deletes a historical session', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final dir = Directory.systemTemp.createTempSync('htk-har-widget-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final client = _FakeClient();
    client.sessions = [...client.sessions, _historicalSession()];
    final source = LiveCaptureSource(client, exportDirectory: dir.path);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('test'));
    await tester.pump();
    await tester.pump();
    expect(find.text('sess_old'), findsOneWidget);

    // The active session shows a disabled checkbox and no destructive actions.
    final activeBox = tester.widget<HtkCheckbox>(
      find.byKey(const ValueKey('session-select-sess_test')),
    );
    expect(activeBox.onChanged, isNull);
    expect(
      find.byKey(const ValueKey('session-delete-sess_test')),
      findsNothing,
    );

    await tester.tap(find.byKey(const ValueKey('session-rename-sess_old')));
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('session-rename-field-sess_old')),
      'renamed work',
    );
    await tester.tap(
      find.byKey(const ValueKey('session-rename-save-sess_old')),
    );
    await tester.pumpAndSettle();
    expect(client.lastRenamedName, 'renamed work');
    expect(find.text('renamed work'), findsOneWidget);
    expect(find.text('old work'), findsNothing);

    final expected = '${dir.path}${Platform.pathSeparator}htk-renamed-work.har';
    // File I/O needs the real event loop; pumpAndSettle alone stays in the
    // widget-test fake-async zone.
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const ValueKey('session-export-sess_old')));
      for (var i = 0; i < 100 && !File(expected).existsSync(); i++) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      // Let the write future's continuation (and its setState) run before the
      // fake-async zone takes over again.
      await Future<void>.delayed(const Duration(milliseconds: 100));
    });
    await tester.pumpAndSettle();
    expect(client.lastExportedId, 'sess_old');
    expect(File(expected).existsSync(), isTrue);
    expect(find.textContaining('Saved $expected'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-delete-sess_old')));
    await tester.pump();
    expect(find.byKey(const ValueKey('session-delete-dialog')), findsOneWidget);
    expect(find.text('Delete session?'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('session-delete-confirm')));
    await tester.pumpAndSettle();

    expect(client.lastDeletedId, 'sess_old');
    expect(find.text('renamed work'), findsNothing);
    expect(find.text('sess_old'), findsNothing);
    expect(source.sessionId, 'sess_test');
  });

  testWidgets('selects multiple sessions and deletes them from the header', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..sessions = [
        ..._FakeClient().sessions,
        _historicalSession(),
        Session(
          id: 'sess_old2',
          name: 'older work',
          state: SessionState.SESSION_STATE_CLOSED,
          startedAtUnixMs: Int64(1764240000000),
          endedAtUnixMs: Int64(1764240100000),
          requestCount: Int64(2),
          bytesCaptured: Int64(12),
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('test'));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('session-select-sess_old')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('session-select-sess_old2')));
    await tester.pump();
    expect(find.text('Delete (2)'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-delete-selected')));
    await tester.pump();
    expect(find.text('Delete sessions?'), findsOneWidget);
    expect(find.textContaining('2 sessions'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('session-delete-confirm')));
    await tester.pumpAndSettle();

    expect(client.deletedIds, containsAll(['sess_old', 'sess_old2']));
    expect(find.text('old work'), findsNothing);
    expect(find.text('older work'), findsNothing);
  });

  testWidgets('the sessions header selects all deletable sessions', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..sessions = [..._FakeClient().sessions, _historicalSession()];
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('test'));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('session-select-all')));
    await tester.pump();
    expect(find.text('Delete (1)'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-delete-selected')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('session-delete-confirm')));
    await tester.pumpAndSettle();
    expect(client.deletedIds, ['sess_old']);
  });

  testWidgets('live screen renders rows and inspector', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/items'),
    );

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => source,
              system: _FakeSystem(),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('LIVE'), findsOneWidget);
    expect(find.text('1 requests'), findsWidgets);
    expect(find.textContaining('api.example.com'), findsWidgets);
    expect(find.text('Follow'), findsOneWidget);

    expect(find.text('Pause'), findsOneWidget);
    await tester.tap(find.text('Pause'));
    await tester.pump();
    expect(find.text('Resume'), findsOneWidget);
    expect(find.text('GET'), findsWidgets);

    await tester.tap(find.text('System'));
    await tester.pump();
    await tester.pump();
    expect(find.text('SYSTEM INTEGRATION'), findsOneWidget);
    expect(find.text('Wi-Fi · 127.0.0.1:8081'), findsOneWidget);
    expect(find.text('Trust CA'), findsOneWidget);

    await tester.tap(find.text('Trust CA'));
    await tester.pump();
    await tester.pump();
    expect(find.text('Remove trust'), findsOneWidget);

    // System is a page now: return to Capture via its header action before
    // opening the session picker.
    await tester.tap(find.byKey(const ValueKey('system-back')));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('test'));
    await tester.pump();
    await tester.pump();
    expect(find.text('SESSIONS'), findsOneWidget);
    expect(find.text('sess_test'), findsOneWidget);
    expect(find.text('1 req'), findsOneWidget);
    expect(find.text('current'), findsOneWidget);
  });

  testWidgets('marks an HTTP/2 upstream exchange', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started(
        'ex_h2',
        'GET',
        'https://api.example.com/items',
        httpVersion: 'h2',
      ),
    );
    client.controller.add(_headers('ex_h2', 200));
    client.controller.add(_completed('ex_h2', 200, 16, 'blob_1'));

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    expect(find.text('H2'), findsOneWidget);

    await tester.tap(find.text('Overview'));
    await tester.pump();
    expect(find.text('h2'), findsOneWidget);
  });

  testWidgets('marks an HTTP/3 upstream exchange', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started(
        'ex_h3',
        'GET',
        'https://api.example.com/items',
        httpVersion: 'h3',
      ),
    );
    client.controller.add(_headers('ex_h3', 200));
    client.controller.add(_completed('ex_h3', 200, 16, 'blob_h3'));

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    expect(find.text('H3'), findsOneWidget);
  });

  testWidgets('marks an h3 pushed child and shows its parent', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started(
        'ex_push',
        'GET',
        'https://cdn.example.com/app.css',
        httpVersion: 'h3',
        parentExchangeId: 'ex_parent_123',
      ),
    );
    client.controller.add(_headers('ex_push', 200));
    client.controller.add(_completed('ex_push', 200, 16, 'blob_push'));

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    expect(find.text('PUSH'), findsOneWidget);
    await tester.tap(find.textContaining('cdn.example.com').last);
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Overview'));
    await tester.pump();
    await tester.pump();

    expect(find.text('Pushed by'), findsOneWidget);
    expect(find.text('ex_parent_123'), findsOneWidget);
  });

  testWidgets('shows response trailers on the Headers tab', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_rpc', 'POST', 'https://api.example.com/rpc'),
    );
    client.controller.add(_headers('ex_rpc', 200));
    client.controller.add(
      _completed(
        'ex_rpc',
        200,
        2,
        'blob_rpc',
        requestTrailers: [Header(name: 'x-checksum', value: 'abc')],
        trailers: [
          Header(name: 'grpc-status', value: '0'),
          Header(name: 'grpc-message', value: 'OK'),
        ],
      ),
    );

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Headers'));
    await tester.pump();
    expect(find.text('REQUEST TRAILERS'), findsOneWidget);
    expect(find.text('x-checksum'), findsOneWidget);
    expect(find.text('RESPONSE TRAILERS'), findsOneWidget);
    expect(find.text('grpc-status'), findsOneWidget);
    expect(find.text('grpc-message'), findsOneWidget);
  });

  testWidgets('replays the selected exchange', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/items'),
    );
    client.controller.add(_headers('ex_1', 200));
    client.controller.add(_completed('ex_1', 200, 16, 'blob_1'));

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => source,
              system: _FakeSystem(),
              monacoEnabled: false,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    expect(find.text('Replay'), findsOneWidget);
    await tester.tap(find.text('Replay'));
    await tester.pump();
    await tester.pump();

    expect(client.lastReplayId, 'ex_1');
    expect(find.textContaining('Replay → 200'), findsOneWidget);
  });

  testWidgets('fetches and renders a live request body once', (tester) async {
    final client = _FakeClient()
      ..blobs['req_1'] = Uint8List.fromList(utf8.encode('hello request'));
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_req', 'POST', 'https://api.example.com/echo'),
    );
    client.controller.add(
      _headers(
        'ex_req',
        200,
        requestHeaders: [
          Header(name: 'content-type', value: 'text/plain'),
          Header(name: 'accept', value: '*/*'),
        ],
      ),
    );
    client.controller.add(
      _completed('ex_req', 200, 16, 'blob_1', requestBlobId: 'req_1'),
    );

    await _pumpLive(tester, source);
    await _openRow(tester);

    // Response is the default side and uses the content-aware viewer.
    expect(find.text('JSON'), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('body-side-request')));
    await tester.pump();
    await tester.pump();

    expect(client.requestedBlobs, contains('req_1'));
    expect(find.text('TEXT'), findsOneWidget);
    expect(find.text('hello request'), findsOneWidget);
    expect(find.text('text/plain'), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsNothing);

    // Switching away and back reuses the fetched bytes: one RPC per exchange.
    await tester.tap(find.byKey(const ValueKey('body-side-response')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('body-side-request')));
    await tester.pump();
    expect(client.requestedBlobs.where((blob) => blob == 'req_1').length, 1);
  });

  testWidgets('renders a JSON request body as a tree', (tester) async {
    final client = _FakeClient()
      ..blobs['req_json'] = Uint8List.fromList(
        utf8.encode('{"cart":{"items":2},"ok":true}'),
      );
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_json', 'POST', 'https://api.example.com/cart'),
    );
    client.controller.add(
      _headers(
        'ex_json',
        200,
        requestHeaders: [
          Header(name: 'content-type', value: 'application/json'),
        ],
      ),
    );
    client.controller.add(
      _completed('ex_json', 200, 16, 'blob_1', requestBlobId: 'req_json'),
    );

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.byKey(const ValueKey('body-side-request')));
    await tester.pump();
    await tester.pump();

    expect(find.text('JSON'), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root/cart')), findsOneWidget);
  });

  testWidgets('fetches a stored request body on the Request side', (
    tester,
  ) async {
    final client = _FakeClient()
      ..blobs['req_stored'] = Uint8List.fromList(
        utf8.encode('stored request payload'),
      )
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_stored',
          startedAtUnixMs: Int64(1764342000000),
          method: 'POST',
          url: 'https://api.example.com/stored',
          status: 200,
          durationMs: Int64(12),
          responseBodyBytes: Int64(0),
          requestBodyBytes: Int64(21),
          requestBody: BlobRef(blobId: 'req_stored', size: Int64(21)),
          requestHeaders: [Header(name: 'content-type', value: 'text/plain')],
          responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.byKey(const ValueKey('body-side-request')));
    await tester.pump();
    await tester.pump();

    expect(client.requestedBlobs, ['req_stored']);
    expect(find.text('stored request payload'), findsOneWidget);
  });

  testWidgets('shows a no-body state for requests without a captured body', (
    tester,
  ) async {
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_none', 'GET', 'https://api.example.com/none'),
    );
    client.controller.add(_headers('ex_none', 200));
    client.controller.add(_completed('ex_none', 200, 16, 'blob_1'));

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.byKey(const ValueKey('body-side-request')));
    await tester.pump();
    await tester.pump();

    expect(find.text('GET has no request body'), findsOneWidget);
    expect(
      client.requestedBlobs.where((blob) => blob.startsWith('req')).length,
      0,
    );
  });

  testWidgets('request body errors offer Retry', (tester) async {
    final client = _FakeClient()
      ..blobErrors['req_err'] = StateError('blob store unavailable')
      ..blobs['req_err'] = Uint8List.fromList(utf8.encode('recovered request'));
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_err', 'POST', 'https://api.example.com/err'),
    );
    client.controller.add(
      _headers(
        'ex_err',
        200,
        requestHeaders: [Header(name: 'content-type', value: 'text/plain')],
      ),
    );
    client.controller.add(
      _completed('ex_err', 200, 16, 'blob_1', requestBlobId: 'req_err'),
    );

    await _pumpLive(tester, source);
    await _openRow(tester);
    await tester.tap(find.byKey(const ValueKey('body-side-request')));
    await tester.pump();
    await tester.pump();

    expect(find.text('Could not load request body'), findsOneWidget);
    expect(find.byKey(const ValueKey('request-body-retry')), findsOneWidget);

    client.blobErrors.remove('req_err');
    await tester.tap(find.byKey(const ValueKey('request-body-retry')));
    await tester.pump();
    await tester.pump();

    expect(find.text('recovered request'), findsOneWidget);
    expect(client.requestedBlobs.where((blob) => blob == 'req_err').length, 2);
  });

  testWidgets('response sides between the viewer and the editor', (
    tester,
  ) async {
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_view', 'GET', 'https://api.example.com/view'),
    );
    client.controller.add(_headers('ex_view', 200));
    client.controller.add(_completed('ex_view', 200, 16, 'blob_1'));

    await _pumpLive(tester, source);
    await _openRow(tester);

    // View is the default: JSON tree, not the old plain-text editor.
    expect(find.text('JSON'), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsOneWidget);
    expect(find.byKey(const ValueKey('body-edit-text')), findsNothing);

    await tester.tap(find.byKey(const ValueKey('body-mode-edit')));
    await tester.pump();

    expect(find.byKey(const ValueKey('body-edit-text')), findsOneWidget);
    expect(find.textContaining('"id": 1'), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsNothing);

    await tester.tap(find.byKey(const ValueKey('body-mode-view')));
    await tester.pump();

    expect(find.byKey(const ValueKey('json-toggle-root')), findsOneWidget);
    expect(find.byKey(const ValueKey('body-edit-text')), findsNothing);
  });

  testWidgets('viewing a body then replaying sends no body override', (
    tester,
  ) async {
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/items'),
    );
    client.controller.add(_headers('ex_1', 200));
    client.controller.add(_completed('ex_1', 200, 16, 'blob_1'));

    await _pumpLive(tester, source);
    await _openRow(tester);

    expect(find.byKey(const ValueKey('json-toggle-root')), findsOneWidget);
    await tester.tap(find.text('Replay'));
    await tester.pump();
    await tester.pump();

    expect(client.lastReplayId, 'ex_1');
    expect(client.lastReplayBody, isNull);
  });

  testWidgets('replaying after editing in Edit sends the edited body', (
    tester,
  ) async {
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/items'),
    );
    client.controller.add(_headers('ex_1', 200));
    client.controller.add(_completed('ex_1', 200, 16, 'blob_1'));

    final controller = _FakeMonacoController('{"edited":true}');
    await _pumpLive(tester, source, bodyController: controller);
    await _openRow(tester);

    await tester.tap(find.byKey(const ValueKey('body-mode-edit')));
    await tester.pump();
    await tester.tap(find.text('Replay'));
    await tester.pump();
    await tester.pump();

    expect(client.lastReplayId, 'ex_1');
    expect(client.lastReplayBody, isNotNull);
    expect(utf8.decode(client.lastReplayBody!), '{"edited":true}');
  });

  testWidgets('selecting another exchange resets side and mode', (
    tester,
  ) async {
    final client = _FakeClient()
      ..blobs['req_a'] = Uint8List.fromList(utf8.encode('request A'));
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_a', 'POST', 'https://a.example.com/one'),
    );
    client.controller.add(
      _headers(
        'ex_a',
        200,
        requestHeaders: [Header(name: 'content-type', value: 'text/plain')],
      ),
    );
    client.controller.add(
      _completed('ex_a', 200, 16, 'blob_1', requestBlobId: 'req_a'),
    );
    client.controller.add(_started('ex_b', 'GET', 'https://b.example.com/two'));
    client.controller.add(_headers('ex_b', 200));
    client.controller.add(_completed('ex_b', 200, 16, 'blob_2'));

    await _pumpLive(tester, source);
    await tester.tap(find.textContaining('b.example.com').last);
    await tester.pump();
    await tester.pump();
    await tester.tap(find.textContaining('a.example.com').last);
    await tester.pump();
    await tester.pump();

    // Request side, then Edit mode, on exchange A.
    await tester.tap(find.byKey(const ValueKey('body-side-request')));
    await tester.pump();
    await tester.pump();
    expect(find.text('request A'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('body-side-response')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('body-mode-edit')));
    await tester.pump();
    expect(find.byKey(const ValueKey('body-edit-text')), findsOneWidget);

    await tester.tap(find.textContaining('b.example.com').last);
    await tester.pump();
    await tester.pump();

    // Back to Response/View: B's JSON viewer, no A request text or editor.
    expect(find.byKey(const ValueKey('body-mode-view')), findsOneWidget);
    expect(find.byKey(const ValueKey('json-toggle-root')), findsOneWidget);
    expect(find.text('request A'), findsNothing);
    expect(find.byKey(const ValueKey('body-edit-text')), findsNothing);
  });

  test('clear search reloads stored rows', () async {
    StoredExchange stored(String id, String url) => StoredExchange(
      id: id,
      startedAtUnixMs: Int64(1764342000000),
      method: 'GET',
      url: url,
      status: 200,
      durationMs: Int64(12),
      responseBodyBytes: Int64(5),
      requestHeaders: [Header(name: 'accept', value: '*/*')],
      responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
    );
    final api = stored('ex_api', 'https://api.example.com/items');
    final other = stored('ex_other', 'https://other.test/health');
    final client = _FakeClient()
      ..storedExchanges = [api, other]
      ..searchResults = [api];
    final source = LiveCaptureSource(client);
    await source.start();
    await source.search('example');
    expect(source.rows, hasLength(1));
    expect(source.searching, isTrue);
    await source.clearSearch();
    expect(source.searching, isFalse);
    expect(source.rows, hasLength(2));
    source.dispose();
  });

  testWidgets('searches stored exchanges and clears back to the session', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    StoredExchange stored(String id, String url) => StoredExchange(
      id: id,
      startedAtUnixMs: Int64(1764342000000),
      method: 'GET',
      url: url,
      status: 200,
      durationMs: Int64(12),
      responseBodyBytes: Int64(5),
      requestHeaders: [Header(name: 'accept', value: '*/*')],
      responseHeaders: [Header(name: 'content-type', value: 'text/plain')],
    );

    final api = stored('ex_api', 'https://api.example.com/items');
    final other = stored('ex_other', 'https://other.test/health');
    final client = _FakeClient()
      ..storedExchanges = [api, other]
      ..searchResults = [api];
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => source,
              system: _FakeSystem(),
              monacoEnabled: false,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.textContaining('other.test'), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('capture-search')),
      'example',
    );
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump();
    await tester.pump();

    expect(client.lastSearchQuery, 'example');
    expect(find.textContaining('api.example.com'), findsOneWidget);
    expect(find.textContaining('other.test'), findsNothing);
    expect(find.text('1 of 1 match'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('capture-search-clear')));
    await tester.pumpAndSettle();

    expect(find.textContaining('other.test'), findsOneWidget);
    expect(find.text('2 requests'), findsWidgets);
  });

  testWidgets('shows WebSocket frames', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..wsFramesResult = [
        WebSocketFrame(
          sequence: Int64(0),
          clientToServer: true,
          opcode: 1,
          length: Int64(4),
          preview: Uint8List.fromList(utf8.encode('ping')),
          truncated: false,
        ),
        WebSocketFrame(
          sequence: Int64(1),
          clientToServer: false,
          opcode: 1,
          length: Int64(5),
          preview: Uint8List.fromList(utf8.encode('hello')),
          truncated: false,
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    client.controller.add(
      _started('ws_1', 'GET', 'https://api.example.com/socket'),
    );
    client.controller.add(
      CaptureEvent(
        sessionId: 'sess_test',
        sequence: Int64(2),
        headers: ExchangeHeaders(
          exchangeId: 'ws_1',
          statusCode: 101,
          requestHeaders: [Header(name: 'upgrade', value: 'websocket')],
          responseHeaders: [Header(name: 'upgrade', value: 'websocket')],
        ),
      ),
    );
    client.controller.add(_completed('ws_1', 101, 0, ''));

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => source,
              system: _FakeSystem(),
              monacoEnabled: false,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com/socket').last);
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Frames'));
    await tester.pump();
    await tester.pump();

    expect(find.text('2 frames'), findsOneWidget);
    expect(find.text('ping'), findsOneWidget);
    expect(find.text('hello'), findsOneWidget);
    expect(find.text('Select a frame to inspect the payload'), findsOneWidget);
  });

  testWidgets('shows SSE events, keeps selection and appends live events', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..sseEventsResult = [
        SseEvent(
          exchangeId: 'sse_1',
          sequence: Int64(0),
          event: 'tick',
          id: '7',
          dataPreview: Uint8List.fromList(utf8.encode('one')),
          dataBlobId: 'blob_one',
          dataSize: Int64(3),
          dataBytes: Int64(3),
          timestampMs: Int64(1764342130000),
        ),
        SseEvent(
          exchangeId: 'sse_1',
          sequence: Int64(1),
          event: '',
          dataPreview: Uint8List.fromList(utf8.encode('hello world')),
          dataBlobId: 'blob_two',
          dataSize: Int64(11),
          dataBytes: Int64(11),
          timestampMs: Int64(1764342130100),
        ),
      ]
      ..blobs['blob_one'] = Uint8List.fromList(utf8.encode('one'))
      ..blobs['blob_two'] = Uint8List.fromList(utf8.encode('hello world'));
    final source = LiveCaptureSource(client);
    await source.start();

    client.controller.add(
      _started('sse_1', 'GET', 'https://api.example.com/events'),
    );
    client.controller.add(
      _headers(
        'sse_1',
        200,
        responseHeaders: [
          Header(
            name: 'content-type',
            value: 'text/event-stream; charset=utf-8',
          ),
        ],
      ),
    );

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com/events').last);
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('sse-tab')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('sse-tab')));
    await tester.pump();
    await tester.pump();

    expect(client.lastSseExchangeId, 'sse_1');
    expect(find.text('2 events'), findsOneWidget);
    expect(find.text('tick'), findsOneWidget);
    expect(find.text('message'), findsOneWidget);
    expect(find.text('one'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('sse-row-1')));
    await tester.pump();
    expect(find.byKey(const ValueKey('sse-detail-name')), findsOneWidget);
    expect(find.text('hello world'), findsWidgets);

    // A live event arrives for the same exchange while the tab is open.
    client.controller.add(
      CaptureEvent(
        sessionId: 'sess_test',
        sequence: Int64(9),
        sse: SseEvent(
          exchangeId: 'sse_1',
          sequence: Int64(2),
          event: 'update',
          id: '8',
          dataPreview: Uint8List.fromList(utf8.encode('live data')),
          data: Uint8List.fromList(utf8.encode('live data')),
          dataSize: Int64(9),
          dataBytes: Int64(9),
          timestampMs: Int64(1764342130200),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 40));
    await tester.pump();

    expect(source.liveSseEvents('sse_1').length, 1);
    expect(source.sseRevision, greaterThan(0));
    expect(find.text('3 events'), findsOneWidget);
    expect(find.text('live data'), findsWidgets);
    expect(find.byKey(const ValueKey('sse-live-2')), findsOneWidget);
    // Selection survives the live append.
    expect(find.byKey(const ValueKey('sse-detail-1')), findsOneWidget);
    expect(find.text('hello world'), findsWidgets);

    // Refresh keeps the selection too.
    await tester.tap(find.byKey(const ValueKey('sse-refresh')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('sse-detail-1')), findsOneWidget);
  });

  testWidgets('SSE empty and error states', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    Future<LiveCaptureSource> pumpSource(_FakeClient client) async {
      final source = LiveCaptureSource(client);
      await source.start();
      client.controller.add(
        _started('sse_empty', 'GET', 'https://api.example.com/events'),
      );
      client.controller.add(
        _headers(
          'sse_empty',
          200,
          responseHeaders: [
            Header(name: 'content-type', value: 'text/event-stream'),
          ],
        ),
      );
      await tester.pumpWidget(_liveScreen(source));
      await tester.pump();
      await tester.pump();
      await tester.tap(find.textContaining('api.example.com/events').last);
      await tester.pump();
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('sse-tab')));
      await tester.pump();
      await tester.pump();
      return source;
    }

    final client = _FakeClient();
    await pumpSource(client);
    expect(find.text('No events captured yet'), findsOneWidget);

    // A failed refresh on an empty list surfaces the error state.
    client.sseEventsError = StateError('daemon offline');
    await tester.tap(find.byKey(const ValueKey('sse-refresh')));
    await tester.pump();
    await tester.pump();
    expect(find.text('Could not load events'), findsOneWidget);
    expect(find.textContaining('daemon offline'), findsOneWidget);
  });

  testWidgets('plain exchanges keep the Body tab and hide Events', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('plain_1', 'GET', 'https://api.example.com/plain'),
    );
    client.controller.add(
      _headers(
        'plain_1',
        200,
        responseHeaders: [
          Header(name: 'content-type', value: 'application/json'),
        ],
      ),
    );

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.textContaining('api.example.com/plain').last);
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('sse-tab')), findsNothing);
    expect(find.text('Body'), findsOneWidget);
    await tester.tap(find.text('Body'));
    await tester.pump();
    expect(find.byKey(const ValueKey('body-side-response')), findsOneWidget);
  });

  testWidgets('WebSocket frames filter by direction, kind and preview', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..wsFramesResult = [
        _wsFrame(
          0,
          clientToServer: true,
          opcode: 1,
          preview: utf8.encode('alpha'),
        ),
        _wsFrame(
          1,
          clientToServer: false,
          opcode: 1,
          preview: utf8.encode('hello'),
        ),
        _wsFrame(2, clientToServer: true, opcode: 2, preview: [0x01, 0x02]),
        _wsFrame(
          3,
          clientToServer: false,
          opcode: 9,
          preview: utf8.encode('hb'),
        ),
        _wsFrame(
          4,
          clientToServer: true,
          opcode: 0,
          preview: utf8.encode('tail'),
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();
    _addWsExchange(client, 'ws_1', 'https://api.example.com/socket');

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com/socket').last);
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Frames'));
    await tester.pump();
    await tester.pump();

    Future<void> tapFilter(String key) async {
      await tester.tap(find.byKey(ValueKey(key)));
      await tester.pump();
    }

    expect(find.text('5 frames'), findsOneWidget);
    expect(find.text('SEQ'), findsOneWidget);
    expect(find.text('PREVIEW'), findsOneWidget);
    expect(find.text('alpha'), findsOneWidget);
    expect(find.text('hello'), findsOneWidget);
    expect(find.text('01 02'), findsOneWidget);
    expect(find.text('hb'), findsOneWidget);
    expect(find.text('tail'), findsOneWidget);

    // direction: server→client leaves the two server frames.
    await tapFilter('frame-filter-direction-serverToClient');
    expect(find.text('2 of 5 visible'), findsOneWidget);
    expect(find.text('hello'), findsOneWidget);
    expect(find.text('hb'), findsOneWidget);
    expect(find.text('alpha'), findsNothing);
    expect(find.text('tail'), findsNothing);

    await tapFilter('frame-filter-direction-all');
    expect(find.text('alpha'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-visible-count')), findsNothing);

    // kind: binary is hex-formatted and excludes text/control.
    await tapFilter('frame-filter-kind-binary');
    expect(find.text('1 of 5 visible'), findsOneWidget);
    expect(find.text('01 02'), findsOneWidget);
    expect(find.text('alpha'), findsNothing);
    expect(find.text('hello'), findsNothing);

    // kind: control covers ping and continuation.
    await tapFilter('frame-filter-kind-control');
    expect(find.text('2 of 5 visible'), findsOneWidget);
    expect(find.text('hb'), findsOneWidget);
    expect(find.text('tail'), findsOneWidget);
    expect(find.text('hello'), findsNothing);

    await tapFilter('frame-filter-kind-all');
    expect(find.text('5 frames'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-visible-count')), findsNothing);

    // text search is case-insensitive and preview-only.
    await tester.enterText(find.byKey(const ValueKey('frame-search')), 'HELLO');
    await tester.pump();
    expect(find.text('hello'), findsOneWidget);
    expect(find.text('alpha'), findsNothing);
    expect(find.text('1 of 5 visible'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('frame-filter-clear')));
    await tester.pump();
    expect(find.text('alpha'), findsOneWidget);
    expect(find.text('hello'), findsOneWidget);
    expect(find.text('01 02'), findsOneWidget);
    expect(find.text('hb'), findsOneWidget);
    expect(find.text('tail'), findsOneWidget);
  });

  testWidgets(
    'WebSocket full-payload search debounces and reports N of total',
    (tester) async {
      tester.view.physicalSize = const Size(1440, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _FakeClient()
        ..wsFramesResult = [
          _wsFrame(
            0,
            clientToServer: true,
            opcode: 1,
            preview: utf8.encode('alpha'),
          ),
          _wsFrame(
            1,
            clientToServer: false,
            opcode: 1,
            preview: utf8.encode('hello'),
          ),
          _wsFrame(2, clientToServer: true, opcode: 2, preview: [0x01, 0x02]),
          _wsFrame(
            3,
            clientToServer: false,
            opcode: 9,
            preview: utf8.encode('hb'),
          ),
          _wsFrame(
            4,
            clientToServer: true,
            opcode: 0,
            preview: utf8.encode('tail'),
          ),
        ]
        ..wsSearchResult = [
          _wsFrame(
            1,
            clientToServer: false,
            opcode: 1,
            preview: utf8.encode('hello'),
          ),
        ];
      final source = LiveCaptureSource(client);
      await source.start();
      _addWsExchange(client, 'ws_1', 'https://api.example.com/socket');

      await tester.pumpWidget(_liveScreen(source));
      await tester.pump();
      await tester.pump();
      await tester.tap(find.textContaining('api.example.com/socket').last);
      await tester.pump();
      await tester.pump();
      await tester.tap(find.text('Frames'));
      await tester.pump();
      await tester.pump();

      // Preview stays local until the scope is switched.
      await tester.enterText(
        find.byKey(const ValueKey('frame-search')),
        'needle',
      );
      await tester.pump(const Duration(milliseconds: 400));
      expect(client.wsSearchCalls, 0);

      await tester.tap(find.byKey(const ValueKey('frame-scope-payload')));
      await tester.pump();
      await tester.pump();
      expect(client.lastWsSearchQuery, 'needle');
      expect(client.wsSearchCalls, 1);
      expect(find.byKey(const ValueKey('frame-payload-count')), findsOneWidget);
      expect(find.text('1 of 5 matching'), findsOneWidget);
      expect(find.text('hello'), findsOneWidget);
      expect(find.text('alpha'), findsNothing);

      // Changing the query debounces; no RPC before the timer fires.
      client.wsSearchResult = [
        _wsFrame(
          1,
          clientToServer: false,
          opcode: 1,
          preview: utf8.encode('hello'),
        ),
        _wsFrame(
          3,
          clientToServer: false,
          opcode: 9,
          preview: utf8.encode('hb'),
        ),
      ];
      await tester.enterText(
        find.byKey(const ValueKey('frame-search')),
        'frame-body',
      );
      await tester.pump(const Duration(milliseconds: 100));
      expect(client.wsSearchCalls, 1);
      await tester.pump(const Duration(milliseconds: 200));
      await tester.pump();
      expect(client.wsSearchCalls, 2);
      expect(client.lastWsSearchQuery, 'frame-body');
      expect(find.text('2 of 5 matching'), findsOneWidget);

      // Direction filters stay local and compose with the daemon result.
      await tester.tap(
        find.byKey(const ValueKey('frame-filter-direction-serverToClient')),
      );
      await tester.pump();
      expect(find.text('2 of 2 visible'), findsOneWidget);
      await tester.tap(
        find.byKey(const ValueKey('frame-filter-direction-clientToServer')),
      );
      await tester.pump();
      expect(find.text('No frames match the filters'), findsOneWidget);

      // Selection survives a refreshed payload search.
      await tester.tap(
        find.byKey(const ValueKey('frame-filter-direction-all')),
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('frame-row-1')));
      await tester.pump();
      expect(find.byKey(const ValueKey('frame-preview-note')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('frame-refresh')));
      await tester.pump();
      await tester.pump();
      expect(client.wsSearchCalls, 3);
      expect(find.byKey(const ValueKey('frame-preview-note')), findsOneWidget);

      // Switching back to Preview restores the local filter over all frames.
      await tester.tap(find.byKey(const ValueKey('frame-scope-preview')));
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('frame-filter-clear')));
      await tester.pump();
      expect(find.text('5 frames'), findsOneWidget);
      expect(find.text('alpha'), findsOneWidget);
      expect(find.byKey(const ValueKey('frame-payload-count')), findsNothing);
    },
  );

  testWidgets('WebSocket reassembled messages are tagged and searched once', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final textStart = _wsFrame(
      0,
      clientToServer: false,
      opcode: 1,
      preview: utf8.encode('hello'),
      payloadSize: 11,
      messageBytes: 11,
      reassembled: true,
    );
    final textContinuation = _wsFrame(
      1,
      clientToServer: false,
      opcode: 0,
      preview: utf8.encode('world'),
      payloadSize: 0,
      messageFirstSequence: 0,
      messageBytes: 11,
      reassembled: true,
    );
    final binaryStart = _wsFrame(
      2,
      clientToServer: true,
      opcode: 2,
      preview: [0xde, 0xad],
      payloadSize: 4,
      messageBytes: 4,
      reassembled: true,
    );
    final binaryContinuation = _wsFrame(
      3,
      clientToServer: true,
      opcode: 0,
      preview: [0xbe, 0xef],
      payloadSize: 0,
      messageFirstSequence: 2,
      messageBytes: 4,
      reassembled: true,
    );
    final client = _FakeClient()
      ..wsFramesResult = [
        textStart,
        textContinuation,
        binaryStart,
        binaryContinuation,
      ]
      ..wsSearchResult = [textStart];
    final source = LiveCaptureSource(client);
    await source.start();
    _addWsExchange(client, 'ws_1', 'https://api.example.com/socket');

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.textContaining('api.example.com/socket').last);
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Frames'));
    await tester.pump();
    await tester.pump();

    // Only the message start is tagged; the continuation rows are not.
    expect(find.byKey(const ValueKey('frame-reassembled-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-reassembled-1')), findsNothing);
    expect(find.byKey(const ValueKey('frame-reassembled-2')), findsOneWidget);
    expect(find.text('4 frames'), findsOneWidget);

    // Text search returns the complete message once, not its fragment.
    await tester.enterText(find.byKey(const ValueKey('frame-search')), 'world');
    await tester.tap(find.byKey(const ValueKey('frame-scope-payload')));
    await tester.pump();
    await tester.pump();
    expect(client.lastWsSearchQuery, 'world');
    expect(find.text('1 of 4 matching'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-row-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-row-1')), findsNothing);

    // Hex search is forwarded unchanged and shows the binary message start.
    client.wsSearchResult = [binaryStart];
    await tester.enterText(
      find.byKey(const ValueKey('frame-search')),
      'DEADBEEF',
    );
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump();
    expect(client.lastWsSearchQuery, 'DEADBEEF');
    expect(find.text('1 of 4 matching'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-row-2')), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-row-3')), findsNothing);
  });

  testWidgets('WebSocket frame filters show a no-matches state with Clear', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..wsFramesResult = [
        _wsFrame(
          0,
          clientToServer: true,
          opcode: 1,
          preview: utf8.encode('ping'),
        ),
        _wsFrame(
          1,
          clientToServer: false,
          opcode: 1,
          preview: utf8.encode('hello'),
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();
    _addWsExchange(client, 'ws_1', 'https://api.example.com/socket');

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com/socket').last);
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Frames'));
    await tester.pump();
    await tester.pump();

    await tester.enterText(find.byKey(const ValueKey('frame-search')), 'zzz');
    await tester.pump();
    expect(find.text('No frames match the filters'), findsOneWidget);
    expect(find.text('0 of 2 visible'), findsOneWidget);
    expect(find.text('ping'), findsNothing);
    expect(find.text('hello'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('frame-empty-clear')));
    await tester.pump();
    expect(find.text('No frames match the filters'), findsNothing);
    expect(find.text('ping'), findsOneWidget);
    expect(find.text('hello'), findsOneWidget);
    expect(find.text('zzz'), findsNothing);
  });

  testWidgets('WebSocket frame selection survives Refresh with filters', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..wsFramesResult = [
        _wsFrame(
          0,
          clientToServer: true,
          opcode: 1,
          preview: utf8.encode('ping'),
        ),
        _wsFrame(
          1,
          clientToServer: false,
          opcode: 1,
          preview: utf8.encode('hello'),
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();
    _addWsExchange(client, 'ws_1', 'https://api.example.com/socket');

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com/socket').last);
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Frames'));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('frame-row-1')));
    await tester.pump();
    expect(find.byKey(const ValueKey('frame-preview-note')), findsOneWidget);

    // Filter, then refresh with a larger list: both filter and selection stay.
    await tester.enterText(find.byKey(const ValueKey('frame-search')), 'hello');
    await tester.pump();
    expect(find.text('1 of 2 visible'), findsOneWidget);

    client.wsFramesResult = [
      ...client.wsFramesResult,
      _wsFrame(
        2,
        clientToServer: false,
        opcode: 1,
        preview: utf8.encode('later'),
      ),
    ];
    await tester.tap(find.byKey(const ValueKey('frame-refresh')));
    await tester.pump();
    await tester.pump();

    expect(find.text('3 frames'), findsOneWidget);
    expect(find.text('1 of 3 visible'), findsOneWidget);
    expect(find.text('later'), findsNothing);
    expect(find.byKey(const ValueKey('frame-preview-note')), findsOneWidget);

    // Clearing the filter keeps the selected frame.
    await tester.tap(find.byKey(const ValueKey('frame-filter-clear')));
    await tester.pump();
    expect(find.text('later'), findsOneWidget);
    expect(find.byKey(const ValueKey('frame-preview-note')), findsOneWidget);
  });

  testWidgets('selecting another WebSocket exchange clears frame selection', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..wsFramesResult = [
        _wsFrame(
          0,
          clientToServer: true,
          opcode: 1,
          preview: utf8.encode('ping'),
        ),
        _wsFrame(
          1,
          clientToServer: false,
          opcode: 1,
          preview: utf8.encode('hello'),
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();
    _addWsExchange(client, 'ws_1', 'https://api.example.com/socket');
    _addWsExchange(client, 'ws_2', 'https://api.example.com/other');

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com/socket').last);
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Frames'));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('frame-row-0')));
    await tester.pump();
    expect(find.byKey(const ValueKey('frame-preview-note')), findsOneWidget);

    // Selecting a different exchange drops the frame selection (and tab).
    await tester.tap(find.textContaining('api.example.com/other').last);
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Frames'));
    await tester.pump();
    await tester.pump();

    expect(find.text('2 frames'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('frame-detail-placeholder')),
      findsOneWidget,
    );
    expect(find.text('Select a frame to inspect the payload'), findsOneWidget);
  });

  testWidgets('edits request headers and replays the overrides', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/items'),
    );
    client.controller.add(_headers('ex_1', 200));
    client.controller.add(_completed('ex_1', 200, 16, 'blob_1'));

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => source,
              system: _FakeSystem(),
              monacoEnabled: false,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Headers'));
    await tester.pump();

    final valueField = find.byKey(const ValueKey('header-value-accept'));
    expect(valueField, findsOneWidget);
    expect(find.text('*/*'), findsOneWidget);

    await tester.enterText(valueField, 'application/json');
    await tester.pump();

    expect(find.text('1 edited'), findsOneWidget);
    expect(find.text('application/json'), findsWidgets);

    await tester.tap(find.text('Replay'));
    await tester.pump();
    await tester.pump();

    expect(client.lastReplayId, 'ex_1');
    expect(client.lastReplayHeaders, contains(('accept', 'application/json')));
    // Unchanged captured headers ride along untouched.
    expect(client.lastReplayHeaders, contains(('x-trace', 'abc')));
    // The capture itself is never edited.
    expect(source.selectedExchange!.requestHeaders['accept'], '*/*');
    expect(source.selectedExchange!.requestHeaders['x-trace'], 'abc');
  });

  testWidgets('removes a request header and replays the removal', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/items'),
    );
    client.controller.add(_headers('ex_1', 200));
    client.controller.add(_completed('ex_1', 200, 16, 'blob_1'));

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => source,
              system: _FakeSystem(),
              monacoEnabled: false,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Headers'));
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('header-remove-x-trace')));
    await tester.pump();

    expect(find.text('1 edited'), findsOneWidget);
    expect(find.text('abc'), findsNothing);

    await tester.tap(find.text('Replay'));
    await tester.pump();
    await tester.pump();

    expect(client.lastReplayId, 'ex_1');
    expect(client.lastReplayRemoveHeaders, ['x-trace']);
    // The remaining captured header is untouched.
    expect(client.lastReplayHeaders, contains(('accept', '*/*')));
    // The capture itself is never edited.
    expect(source.selectedExchange!.requestHeaders['x-trace'], 'abc');
  });

  testWidgets('reset all clears header edits and replays without overrides', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/items'),
    );
    client.controller.add(_headers('ex_1', 200));
    client.controller.add(_completed('ex_1', 200, 16, 'blob_1'));

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => source,
              system: _FakeSystem(),
              monacoEnabled: false,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Headers'));
    await tester.pump();

    await tester.enterText(
      find.byKey(const ValueKey('header-value-accept')),
      'text/plain',
    );
    await tester.pump();
    expect(find.text('1 edited'), findsOneWidget);

    await tester.tap(find.text('Reset all'));
    await tester.pump();

    expect(find.textContaining('edited'), findsNothing);
    expect(find.text('*/*'), findsOneWidget);

    await tester.tap(find.text('Replay'));
    await tester.pump();
    await tester.pump();

    expect(client.lastReplayId, 'ex_1');
    expect(client.lastReplayHeaders, isEmpty);
  });

  testWidgets('rules overlay adds and saves a mock rule', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: Stack(
              children: [
                RulesOverlay(
                  client: client,
                  onClose: () {},
                  pauseConditionStore: _MemoryPauseConditionStore(),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('No rules yet'), findsOneWidget);
    await tester.tap(find.text('Add rule'));
    await tester.pump();

    await tester.enterText(
      find.byKey(const ValueKey('rules-name')),
      'Block ads',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-host')),
      'ads.test',
    );

    await tester.ensureVisible(find.text('Mock off'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Mock off'));
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-status')),
      '418',
    );
    await tester.enterText(
      find.byKey(const ValueKey('rules-mock-body')),
      'teapot',
    );

    final pauseResponse = find.text('Pause response (breakpoint) off');
    await tester.ensureVisible(pauseResponse);
    await tester.pumpAndSettle();
    await tester.tap(pauseResponse);
    await tester.pump();

    final responseBase64 = find.byKey(
      const ValueKey('rules-response-body-base64-toggle'),
    );
    await tester.ensureVisible(responseBase64);
    await tester.pumpAndSettle();
    await tester.tap(responseBase64);
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('rules-response-body-base64')),
      'AAEC/w==',
    );

    await tester.tap(find.text('Save'));
    await tester.pump();
    await tester.pump();

    final saved = client.lastRulesJson ?? '';
    expect(saved, contains('Block ads'));
    expect(saved, contains('ads.test'));
    expect(saved, contains('418'));
    expect(saved, contains('teapot'));
    expect(saved, contains('"pause_response": true'));
    expect(saved, contains('"response_body_base64": "AAEC/w=="'));
    expect(find.textContaining('Saved'), findsOneWidget);
  });

  testWidgets('paused overlay continues a request with edits', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..pausedRequests = [
        PausedRequest(
          id: 'ex_pause',
          method: 'POST',
          url: 'https://api.test/items',
          headers: [Header(name: 'x-original', value: '1')],
          body: Uint8List.fromList(utf8.encode('original')),
          bodyBytes: Int64(8),
          ruleName: 'pause',
        ),
      ];
    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: Stack(
              children: [PausedOverlay(client: client, onClose: () {})],
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('Paused exchanges'), findsOneWidget);
    expect(find.textContaining('https://api.test/items'), findsWidgets);
    expect(find.textContaining('pause'), findsWidgets);

    await tester.enterText(
      find.byKey(const ValueKey('pause-headers')),
      'x-edited: 2',
    );
    await tester.enterText(find.byKey(const ValueKey('pause-body')), 'edited');
    await tester.tap(find.text('Continue'));
    await tester.pump();
    await tester.pump();

    expect(client.lastResolvedPauseId, 'ex_pause');
    expect(client.lastResolveContinue, isTrue);
    expect(client.lastResolveHeaders, [('x-edited', '2')]);
    expect(utf8.decode(client.lastResolveBody ?? const []), 'edited');
  });

  testWidgets('paused overlay edits a response breakpoint', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..pausedRequests = [
        PausedRequest(
          id: 'ex_response',
          method: 'GET',
          url: 'https://api.test/image',
          headers: [Header(name: 'content-type', value: 'image/png')],
          body: Uint8List.fromList([0, 1, 2, 255]),
          bodyBytes: Int64(4),
          ruleName: 'pause-response',
          direction: PauseDirection.PAUSE_DIRECTION_RESPONSE,
          status: 200,
        ),
      ];
    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: Stack(
              children: [PausedOverlay(client: client, onClose: () {})],
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.textContaining('response 200'), findsOneWidget);
    expect(find.text('RESPONSE STATUS'), findsOneWidget);
    expect(find.text('RESPONSE HEADERS'), findsOneWidget);
    // The binary body is not valid UTF-8, so the editor starts in base64.
    expect(find.text('Base64 on'), findsOneWidget);
    expect(find.text('200'), findsWidgets);

    await tester.enterText(find.byKey(const ValueKey('pause-status')), '202');
    await tester.enterText(
      find.byKey(const ValueKey('pause-headers')),
      'content-type: application/octet-stream\nx-paused: 1',
    );
    await tester.enterText(
      find.byKey(const ValueKey('pause-body')),
      base64Encode([9, 8, 7]),
    );
    await tester.tap(find.text('Continue'));
    await tester.pump();
    await tester.pump();

    expect(client.lastResolvedPauseId, 'ex_response');
    expect(client.lastResolveStatus, 202);
    expect(client.lastResolveHeaders, [
      ('content-type', 'application/octet-stream'),
      ('x-paused', '1'),
    ]);
    expect(client.lastResolveBody, [9, 8, 7]);
  });

  testWidgets(
    'paused response shows the configured limit and reuses its body',
    (tester) async {
      tester.view.physicalSize = const Size(1440, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final client = _FakeClient()
        ..pausedRequests = [
          PausedRequest(
            id: 'ex_truncated',
            method: 'GET',
            url: 'https://api.test/large',
            body: Uint8List.fromList(utf8.encode('origi')),
            bodyBytes: Int64(100),
            bodyTruncated: true,
            bodyLimitBytes: Int64(4096),
            ruleName: 'pause-response',
            direction: PauseDirection.PAUSE_DIRECTION_RESPONSE,
            status: 200,
          ),
        ];
      await tester.pumpWidget(
        HtkThemeScope(
          brightness: Brightness.dark,
          child: Directionality(
            textDirection: TextDirection.ltr,
            child: MediaQuery(
              data: const MediaQueryData(size: Size(1440, 900)),
              child: Stack(
                children: [PausedOverlay(client: client, onClose: () {})],
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.pump();

      expect(
        find.textContaining('body truncated to 5 of 100 B'),
        findsOneWidget,
      );
      expect(
        find.textContaining('pause_body_limit_bytes 4096'),
        findsOneWidget,
      );

      // Continue without edits sends no body override: the proxy keeps the
      // already-buffered full response instead of re-buffering the preview.
      await tester.tap(find.text('Continue'));
      await tester.pump();
      await tester.pump();
      expect(client.lastResolvedPauseId, 'ex_truncated');
      expect(client.lastResolveBody, isNull);
    },
  );

  testWidgets('offers to start the daemon when offline', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    var attempts = 0;
    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => throw StateError('daemon offline'),
              system: _FakeSystem(),
              startDaemon: () async {
                attempts++;
                return const DaemonLaunchResult(
                  started: false,
                  message: 'Could not find the htk binary',
                );
              },
              monacoEnabled: false,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('Connect HTK'), findsOneWidget);
    await tester.tap(find.text('Start daemon'));
    await tester.pump();
    await tester.pump();

    expect(attempts, 1);
    expect(
      find.textContaining('Could not find the htk binary'),
      findsOneWidget,
    );
  });

  testWidgets('first-run panel guides CA trust and proxy setup', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    final system = _FakeSystem();

    await tester.pumpWidget(_liveScreen(source, system: system));
    await tester.pump();
    await tester.pump();

    expect(find.text('Finish setting up'), findsOneWidget);
    await tester.tap(find.text('Trust certificate'));
    await tester.pump();
    await tester.pump();
    expect(system.trusted, isTrue);

    await tester.tap(find.text('Enable proxy'));
    await tester.pump();
    await tester.pump();
    expect(system.proxyEnabled, isTrue);

    // Once both steps are done, the panel gives way to the capture view.
    await tester.pump();
    expect(find.text('Waiting for traffic'), findsOneWidget);
  });

  testWidgets('skip reverses to an Open setup strip in the empty capture', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    // The connect panel's System settings action is available even before the
    // CA/proxy are finished.
    expect(find.text('Finish setting up'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('daemon-open-setup')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('system-page')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('system-back')));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Skip'));
    await tester.pump();
    await tester.pump();

    // Dismissed with setup still incomplete: a compact guidance strip, not a
    // bare "Waiting for traffic" dead end.
    expect(find.byKey(const ValueKey('capture-ready-strip')), findsOneWidget);
    final strip = tester.getRect(
      find.byKey(const ValueKey('capture-ready-strip')),
    );
    expect(strip.width, lessThan(700));
    expect(strip.height, lessThan(180));
    expect(strip.top, lessThan(260));
    expect(find.text('Capture is ready'), findsOneWidget);
    expect(find.text('Waiting for traffic'), findsNothing);
    expect(find.textContaining('Trust the CA'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('empty-open-setup')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('system-page')), findsOneWidget);
  });

  testWidgets('warns and recovers when the proxy outlives the daemon', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final system = _FakeSystem()..proxyEnabled = true;

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: MediaQuery(
            data: const MediaQueryData(size: Size(1440, 900)),
            child: LiveCaptureScreen(
              connect: () async => throw StateError('daemon offline'),
              system: system,
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(
      find.textContaining('System proxy is on but the daemon is offline'),
      findsOneWidget,
    );

    await tester.tap(find.text('Disable proxy'));
    await tester.pump();
    await tester.pump();
    expect(system.proxyEnabled, isFalse);
    expect(
      find.textContaining('System proxy is on but the daemon is offline'),
      findsNothing,
    );
  });

  testWidgets('Cmd+F focuses search, Escape clears it and arrows select rows', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _storedRows(3);
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    expect(source.selected, -1);

    // Cmd+F focuses the search field.
    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyF);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyF);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();

    final search = find.byKey(const ValueKey('capture-search'));
    final editable = tester.widget<EditableText>(
      find.descendant(of: search, matching: find.byType(EditableText)),
    );
    expect(editable.focusNode.hasFocus, isTrue);

    // Arrow keys stay with the text field while it is focused.
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, -1);

    await tester.enterText(search, 'example');
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump();
    await tester.pump();
    expect(client.lastSearchQuery, 'example');
    expect(source.searching, isTrue);

    // Escape clears the query and returns focus to the screen.
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    await tester.pump();
    expect(source.searching, isFalse);
    expect(editable.focusNode.hasFocus, isFalse);
    expect(find.text('3 requests'), findsWidgets);

    // Down walks the list and clamps at the last row; Up walks back.
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 0);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 1);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 2);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 2, reason: 'clamped at the last row');
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowUp);
    await tester.pump();
    expect(source.selected, 1);
  });

  testWidgets('scrolling drives Follow and manual toggles still work', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _storedRows(80);
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    final list = find.byKey(const ValueKey('capture-list'));
    expect(find.byKey(const ValueKey('follow-on')), findsOneWidget);

    // Scrolling away from the bottom turns Follow off.
    await tester.drag(list, const Offset(0, -120));
    await tester.pump();
    expect(find.byKey(const ValueKey('follow-off')), findsOneWidget);

    // The manual toggle jumps back to live and is not overridden.
    await tester.tap(find.byKey(const ValueKey('follow-off')));
    await tester.pump();
    expect(find.byKey(const ValueKey('follow-on')), findsOneWidget);
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('follow-on')), findsOneWidget);

    // Scrolling away again turns it off... (drag down from the bottom)
    await tester.drag(list, const Offset(0, 120));
    await tester.pump();
    expect(find.byKey(const ValueKey('follow-off')), findsOneWidget);

    // ...and reaching the bottom turns it back on.
    await tester.drag(list, const Offset(0, -20000));
    await tester.pump();
    expect(find.byKey(const ValueKey('follow-on')), findsOneWidget);
  });

  testWidgets('Overview copies the URL and a curl command', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final clipboardCalls = <MethodCall>[];
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') clipboardCalls.add(call);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_1', 'GET', 'https://api.example.com/items'),
    );
    client.controller.add(_headers('ex_1', 200));

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Overview'));
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('copy-url')));
    await tester.pump();
    await tester.pump();

    expect(clipboardCalls, hasLength(1));
    expect(
      (clipboardCalls.single.arguments as Map)['text'],
      'https://api.example.com/items',
    );
    expect(find.text('Copied'), findsOneWidget);

    // The confirmation resets on its own.
    await tester.pump(const Duration(milliseconds: 1600));
    await tester.pump();
    expect(find.text('Copied'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('copy-curl')));
    await tester.pump();
    await tester.pump();

    expect(clipboardCalls, hasLength(2));
    expect(
      (clipboardCalls.last.arguments as Map)['text'],
      "curl -X GET 'https://api.example.com/items' "
      "-H 'accept: */*' -H 'x-trace: abc'",
    );
    expect(find.text('Copied'), findsOneWidget);
    await tester.pump(const Duration(milliseconds: 1600));
  });

  testWidgets('Overview and header values are drag-selectable and copy', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final clipboardCalls = <MethodCall>[];
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') clipboardCalls.add(call);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_sel', 'GET', 'https://api.example.com/items'),
    );
    client.controller.add(
      _headers(
        'ex_sel',
        200,
        responseHeaders: [
          Header(name: 'content-type', value: 'application/json'),
        ],
      ),
    );

    await tester.pumpWidget(
      Directionality(
        textDirection: TextDirection.ltr,
        child: Overlay(
          initialEntries: [
            OverlayEntry(
              builder: (_) =>
                  DefaultTextEditingShortcuts(child: _liveScreen(source)),
            ),
          ],
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('api.example.com').last);
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Overview'));
    await tester.pump();

    final url = find.text('https://api.example.com/items');
    expect(url, findsOneWidget);
    final rect = tester.getRect(url);
    final drag = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await drag.down(rect.centerLeft + const Offset(2, 0));
    await tester.pump();
    await drag.moveTo(rect.centerRight - const Offset(2, 0));
    await tester.pump();
    await drag.up();
    await tester.pump();

    // The mouse drag selects part of the URL; a plain copy copies only it.
    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyC);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyC);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();
    expect(
      (clipboardCalls.single.arguments as Map)['text'],
      contains('api.example.com'),
    );
    clipboardCalls.clear();

    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyA);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyA);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyC);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyC);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();
    expect(
      (clipboardCalls.single.arguments as Map)['text'],
      contains('https://api.example.com/items'),
    );
    clipboardCalls.clear();

    await tester.tap(find.text('Headers'));
    await tester.pump();

    final headerValue = find.text('application/json');
    expect(headerValue, findsOneWidget);
    final headerRect = tester.getRect(headerValue);
    final headerDrag = await tester.createGesture(
      kind: PointerDeviceKind.mouse,
    );
    await headerDrag.down(headerRect.centerLeft + const Offset(2, 0));
    await tester.pump();
    await headerDrag.moveTo(headerRect.centerRight - const Offset(2, 0));
    await tester.pump();
    await headerDrag.up();
    await tester.pump();

    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyC);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyC);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();
    expect(
      (clipboardCalls.single.arguments as Map)['text'],
      contains('application'),
    );
    clipboardCalls.clear();
  }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

  testWidgets('copies the captured scheme for non-loopback http', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final clipboardCalls = <MethodCall>[];
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') clipboardCalls.add(call);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    client.controller.add(
      _started('ex_plain', 'GET', 'http://intranet.test/page'),
    );
    client.controller.add(_headers('ex_plain', 200));

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('intranet.test').last);
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('Overview'));
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('copy-url')));
    await tester.pump();
    await tester.pump();

    // Plain HTTP on a non-loopback host must keep its scheme.
    expect(
      (clipboardCalls.single.arguments as Map)['text'],
      'http://intranet.test/page',
    );
    await tester.pump(const Duration(milliseconds: 1600));
  });

  testWidgets('paused capture shows a paused empty state and status', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(
      _liveScreen(
        source,
        system: _FakeSystem()
          ..trusted = true
          ..proxyEnabled = true,
      ),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('Waiting for traffic'), findsOneWidget);

    await tester.tap(find.text('Pause'));
    await tester.pump();
    await tester.pump();

    expect(find.text('Capture paused'), findsOneWidget);
    expect(find.textContaining('Resume to capture'), findsOneWidget);
    expect(find.text('paused'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('resume-capture')));
    await tester.pump();
    await tester.pump();

    expect(find.text('Waiting for traffic'), findsOneWidget);
    expect(find.text('paused'), findsNothing);
  });

  testWidgets('rail badge counts paused exchanges', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('rail-pause-badge')), findsNothing);

    client.pausedRequests = [_pausedRequest('ex_1'), _pausedRequest('ex_2')];
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();

    final badge = find.byKey(const ValueKey('rail-pause-badge'));
    expect(badge, findsOneWidget);
    expect(
      find.descendant(of: badge, matching: find.text('2')),
      findsOneWidget,
    );

    // Resolving drops the count back to one and the badge follows immediately,
    // without waiting for the next poll.
    client.pausedRequests = [_pausedRequest('ex_1')];
    await tester.tap(find.text('Abort'));
    await tester.pump();
    await tester.pump();
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('rail-pause-badge')),
        matching: find.text('1'),
      ),
      findsOneWidget,
    );
  });

  testWidgets('a new pause switches to Paused and leaving keeps it closed', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    expect(find.byType(PausedOverlay), findsNothing);

    client.pausedRequests = [_pausedRequest('ex_1')];
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();
    expect(find.byType(PausedOverlay), findsOneWidget);
    expect(
      tester
          .widget<RailButton>(find.byKey(const ValueKey('rail-pause')))
          .selected,
      isTrue,
    );

    // Leaving the page with the count unchanged does not reopen it.
    await tester.tap(find.byKey(const ValueKey('paused-back')));
    await tester.pump();
    await tester.pump();
    expect(find.byType(PausedOverlay), findsNothing);
    expect(find.byKey(const ValueKey('capture-section')), findsOneWidget);
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();
    expect(find.byType(PausedOverlay), findsNothing);

    // A further increase (1 -> 2) switches again.
    client.pausedRequests = [_pausedRequest('ex_1'), _pausedRequest('ex_2')];
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();
    expect(find.byType(PausedOverlay), findsOneWidget);
  });

  testWidgets('a new pause on another page only updates the badge', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('rail-rules')));
    await tester.pump();
    await tester.pump();
    expect(find.byType(RulesOverlay), findsOneWidget);
    expect(
      tester.widget<RulesOverlay>(find.byType(RulesOverlay)).embedded,
      isTrue,
    );

    client.pausedRequests = [_pausedRequest('ex_1')];
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();
    expect(find.byType(PausedOverlay), findsNothing);
    expect(find.byType(RulesOverlay), findsOneWidget);
    expect(find.byKey(const ValueKey('rail-pause-badge')), findsOneWidget);
    expect(
      tester
          .widget<RailButton>(find.byKey(const ValueKey('rail-rules')))
          .selected,
      isTrue,
    );
  });

  testWidgets('the rail pause button opens the page manually', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('rail-pause')));
    await tester.pump();
    await tester.pump();
    expect(find.byType(PausedOverlay), findsOneWidget);
    expect(find.text('Paused exchanges'), findsOneWidget);
    expect(
      tester.widget<PausedOverlay>(find.byType(PausedOverlay)).embedded,
      isTrue,
    );
  });

  testWidgets('conditional pauses auto-resume only when conditions fail', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..removePausedOnResolve = true
      ..rulesJson = encodeRules([
        CaptureRule(
          name: 'conditional-response',
          host: 'api.test',
          pauseResponse: true,
          pauseConditions: PauseConditions(
            responseHeaders: const [RuleHeader('x-debug', 'yes')],
            statusMin: 500,
            statusMax: 599,
          ),
        ),
      ]);
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    PausedRequest response(String id, int status) => PausedRequest(
      id: id,
      method: 'GET',
      url: 'https://api.test/$id',
      headers: [Header(name: 'x-debug', value: 'yes please')],
      body: Uint8List.fromList(utf8.encode('{"detail":"boom"}')),
      bodyBytes: Int64(18),
      ruleName: 'conditional-response',
      direction: PauseDirection.PAUSE_DIRECTION_RESPONSE,
      status: status,
    );

    client.pausedRequests = [
      response('ex_match', 503),
      response('ex_skip', 200),
    ];
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();
    await tester.pump();

    // Only the pause whose status fails the rule is continued automatically.
    expect(client.resolvedPauseIds, ['ex_skip']);
    expect(client.lastResolveContinue, isTrue);
    final badge = find.byKey(const ValueKey('rail-pause-badge'));
    expect(badge, findsOneWidget);
    expect(
      find.descendant(of: badge, matching: find.text('1')),
      findsOneWidget,
    );
    expect(find.textContaining('Auto-resumed 1 pause'), findsOneWidget);
    expect(find.byType(PausedOverlay), findsOneWidget);
  });

  testWidgets('pause badge polls once a second', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    final calls = client.listPausedCalls;

    // The badge is at most one (1 s) tick behind the daemon.
    await tester.pump(const Duration(seconds: 1));
    await tester.pump();
    expect(client.listPausedCalls, greaterThan(calls));
  });

  testWidgets('paused polling stops when the screen is disposed', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    expect(client.listPausedCalls, greaterThan(0));

    await tester.pumpWidget(const SizedBox());
    final calls = client.listPausedCalls;
    await tester.pump(const Duration(seconds: 6));
    expect(client.listPausedCalls, calls);
  });

  testWidgets('rail switches the content pane between every section', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    RailButton rail(String key) =>
        tester.widget<RailButton>(find.byKey(ValueKey(key)));

    expect(find.byKey(const ValueKey('capture-section')), findsOneWidget);
    expect(rail('rail-capture').selected, isTrue);

    await tester.tap(find.byKey(const ValueKey('rail-rules')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('capture-section')), findsNothing);
    expect(find.byType(RulesOverlay), findsOneWidget);
    expect(
      tester.widget<RulesOverlay>(find.byType(RulesOverlay)).embedded,
      isTrue,
    );
    expect(rail('rail-rules').selected, isTrue);
    expect(rail('rail-capture').selected, isFalse);

    await tester.tap(find.byKey(const ValueKey('rail-pause')));
    await tester.pump();
    await tester.pump();
    expect(find.byType(PausedOverlay), findsOneWidget);
    expect(
      tester.widget<PausedOverlay>(find.byType(PausedOverlay)).embedded,
      isTrue,
    );
    expect(rail('rail-pause').selected, isTrue);

    await tester.tap(find.byKey(const ValueKey('rail-system')));
    await tester.pump();
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('system-page')), findsOneWidget);
    expect(find.text('SYSTEM INTEGRATION'), findsOneWidget);
    expect(rail('rail-system').selected, isTrue);

    await tester.tap(find.byKey(const ValueKey('rail-devices')));
    await tester.pump();
    expect(find.byKey(const ValueKey('devices-page')), findsOneWidget);
    expect(find.text('Remote access'), findsOneWidget);
    expect(find.text('Pair a phone'), findsOneWidget);
    expect(rail('rail-devices').selected, isTrue);

    await tester.tap(find.byKey(const ValueKey('rail-settings')));
    await tester.pump();
    expect(find.byKey(const ValueKey('settings-page')), findsOneWidget);
    expect(find.text('~/.htk/store'), findsOneWidget);
    expect(find.text('127.0.0.1:8081'), findsOneWidget);
    expect(find.text('127.0.0.1:8443'), findsWidgets);
    expect(find.text('HTTP/3 (QUIC)'), findsOneWidget);
    expect(find.text('AI assist (optional)'), findsOneWidget);
    expect(find.byKey(const ValueKey('settings-ai-enabled')), findsOneWidget);
    expect(find.byKey(const ValueKey('settings-ai-base-url')), findsOneWidget);
    expect(find.byKey(const ValueKey('settings-ai-key')), findsOneWidget);
    expect(rail('rail-settings').selected, isTrue);

    await tester.tap(find.byKey(const ValueKey('rail-capture')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('capture-section')), findsOneWidget);
    expect(find.byKey(const ValueKey('capture-list')), findsOneWidget);
    expect(rail('rail-capture').selected, isTrue);
    expect(find.byType(RulesOverlay), findsNothing);
    expect(find.byType(PausedOverlay), findsNothing);
  });

  testWidgets('rules save and reload work embedded in the content pane', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..rulesJson = '{"rules":[{"id":"a","name":"Existing"}]}';
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-rules')));
    await tester.pump();
    await tester.pump();
    expect(find.text('Existing'), findsWidgets);

    await tester.tap(find.text('Add rule'));
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('rules-name')),
      'Embedded rule',
    );
    await tester.tap(find.text('Save'));
    await tester.pump();
    await tester.pump();
    expect(client.lastRulesJson, contains('Embedded rule'));

    client.rulesJson = '{"rules":[{"id":"b","name":"From daemon"}]}';
    await tester.tap(find.text('Reload'));
    await tester.pump();
    await tester.pump();
    expect(find.text('From daemon'), findsWidgets);
  });

  testWidgets('paused resolve works embedded in the content pane', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..pausedRequests = [_pausedRequest('ex_embedded')];
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-pause')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('paused-page')), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('pause-headers')),
      'x-page: 1',
    );
    await tester.tap(find.text('Continue'));
    await tester.pump();
    await tester.pump();
    expect(client.lastResolvedPauseId, 'ex_embedded');
    expect(client.lastResolveContinue, isTrue);
    expect(client.lastResolveHeaders, [('x-page', '1')]);
  });

  testWidgets('system page toggles proxy and certificate trust', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    final system = _FakeSystem();
    await source.start();

    await tester.pumpWidget(_liveScreen(source, system: system));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-system')));
    await tester.pump();
    await tester.pump();
    await tester.pump();
    expect(find.text('SYSTEM INTEGRATION'), findsOneWidget);
    expect(find.text('Wi-Fi · 127.0.0.1:8081'), findsOneWidget);

    await tester.tap(find.text('Enable'));
    await tester.pump();
    await tester.pump();
    expect(system.proxyEnabled, isTrue);
    expect(find.text('Disable'), findsOneWidget);

    await tester.tap(find.text('Trust CA'));
    await tester.pump();
    await tester.pump();
    expect(system.trusted, isTrue);
    expect(find.text('Remove trust'), findsOneWidget);
  });

  testWidgets('capture selection and filters survive rail navigation', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('filter-method-get')));
    await tester.pump();
    expect(find.text('2 / 3'), findsOneWidget);
    await tester.tap(find.textContaining('/items'));
    await tester.pump();
    await tester.pump();
    expect(source.selected, 0);

    await tester.enterText(
      find.byKey(const ValueKey('capture-host-filter')),
      'api',
    );
    await tester.pump();
    expect(find.text('1 / 3'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('rail-rules')));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-capture')));
    await tester.pump();
    await tester.pump();

    expect(source.selected, 0);
    expect(find.text('1 / 3'), findsOneWidget);
    expect(find.textContaining('/items'), findsWidgets);
    expect(
      tester
          .widget<EditableText>(
            find.descendant(
              of: find.byKey(const ValueKey('capture-host-filter')),
              matching: find.byType(EditableText),
            ),
          )
          .controller
          .text,
      'api',
    );
  });

  testWidgets('capture search text survives rail navigation', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.enterText(
      find.byKey(const ValueKey('capture-search')),
      'items',
    );
    await tester.tap(find.byKey(const ValueKey('rail-rules')));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-capture')));
    await tester.pump();
    await tester.pump();

    expect(
      tester
          .widget<EditableText>(
            find.descendant(
              of: find.byKey(const ValueKey('capture-search')),
              matching: find.byType(EditableText),
            ),
          )
          .controller
          .text,
      'items',
    );

    // Let the debounce run, then clear the query so no timer outlives the test.
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump();
    expect(client.lastSearchQuery, 'items');
    await tester.tap(find.byKey(const ValueKey('capture-search-clear')));
    await tester.pump();
    await tester.pump();
  });

  testWidgets('Up/Down and Cmd+F only act in the Capture section', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 0);

    await tester.tap(find.byKey(const ValueKey('rail-rules')));
    await tester.pump();
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 0, reason: 'arrows do not move capture rows');

    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyF);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyF);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();
    expect(find.byKey(const ValueKey('capture-search')), findsNothing);

    await tester.tap(find.byKey(const ValueKey('rail-capture')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('capture-search')), findsOneWidget);
  });

  testWidgets('filters rows by method, status and host, and Clear restores', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    expect(find.textContaining('/items'), findsOneWidget);
    expect(find.textContaining('/orders'), findsOneWidget);
    expect(find.textContaining('/health'), findsOneWidget);
    expect(find.text('3 / 3'), findsOneWidget);

    // Method hides the other rows and shows the visible/total count.
    await tester.tap(find.byKey(const ValueKey('filter-method-post')));
    await tester.pump();
    expect(find.textContaining('/orders'), findsOneWidget);
    expect(find.textContaining('/items'), findsNothing);
    expect(find.textContaining('/health'), findsNothing);
    expect(find.text('1 / 3'), findsOneWidget);
    expect(find.byKey(const ValueKey('capture-filter-clear')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('capture-filter-clear')));
    await tester.pump();
    expect(find.textContaining('/items'), findsOneWidget);
    expect(find.text('3 / 3'), findsOneWidget);

    // Status class hides everything except the 500.
    await tester.tap(find.byKey(const ValueKey('filter-status-serverError')));
    await tester.pump();
    expect(find.textContaining('/orders'), findsOneWidget);
    expect(find.textContaining('/items'), findsNothing);
    expect(find.text('1 / 3'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('capture-filter-clear')));
    await tester.pump();

    // Host is a case-insensitive contains match.
    await tester.enterText(
      find.byKey(const ValueKey('capture-host-filter')),
      'OTHER',
    );
    await tester.pump();
    expect(find.textContaining('/health'), findsOneWidget);
    expect(find.textContaining('/items'), findsNothing);
    expect(find.text('1 / 3'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('capture-filter-clear')));
    await tester.pump();
    expect(find.text('OTHER'), findsNothing);
    expect(find.textContaining('/items'), findsOneWidget);
    expect(find.text('3 / 3'), findsOneWidget);

    // Filters that hide everything get their own state and Clear action.
    await tester.tap(find.byKey(const ValueKey('filter-status-redirect')));
    await tester.pump();
    expect(find.text('No requests match the filters'), findsOneWidget);
    expect(find.byKey(const ValueKey('capture-list')), findsNothing);

    await tester.tap(find.byKey(const ValueKey('filter-empty-clear')));
    await tester.pump();
    expect(find.textContaining('/items'), findsOneWidget);
    expect(find.textContaining('/orders'), findsOneWidget);
    expect(find.text('3 / 3'), findsOneWidget);
  });

  testWidgets('tag chips filter with OR and survive rail navigation', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final store = _MemoryAnnotationStore()
      ..saved = {
        annotationKey('sess_test', 'ex_items'): const ExchangeAnnotation(
          tags: ['bug'],
        ),
        annotationKey('sess_test', 'ex_orders'): const ExchangeAnnotation(
          tags: ['bug', 'auth'],
        ),
        annotationKey('sess_test', 'ex_health'): const ExchangeAnnotation(
          tags: ['Auth'],
        ),
      };
    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source, annotationStore: store);

    // Counts fold case and chips are sorted by label.
    expect(find.text('bug 2'), findsOneWidget);
    expect(find.text('auth 2'), findsOneWidget);
    expect(find.text('3 / 3'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('filter-tag-bug')));
    await tester.pump();
    expect(find.text('2 / 3'), findsOneWidget);
    expect(find.textContaining('/items'), findsOneWidget);
    expect(find.textContaining('/orders'), findsOneWidget);
    expect(find.textContaining('/health'), findsNothing);

    // A second tag widens the result: OR within the tag dimension.
    await tester.tap(find.byKey(const ValueKey('filter-tag-auth')));
    await tester.pump();
    expect(find.text('3 / 3'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('filter-tag-bug')));
    await tester.pump();
    expect(find.text('2 / 3'), findsOneWidget);
    expect(find.textContaining('/items'), findsNothing);
    expect(find.textContaining('/orders'), findsOneWidget);
    expect(find.textContaining('/health'), findsOneWidget);

    // The tag filter survives leaving and re-entering Capture.
    await tester.tap(find.byKey(const ValueKey('rail-rules')));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-capture')));
    await tester.pump();
    await tester.pump();
    expect(find.text('2 / 3'), findsOneWidget);
    expect(find.textContaining('/items'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('capture-filter-clear-tags')));
    await tester.pump();
    expect(find.text('3 / 3'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('capture-filter-clear-tags')),
      findsNothing,
    );
  });

  testWidgets('tag filter composes with search and palette clears tags', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final store = _MemoryAnnotationStore()
      ..saved = {
        annotationKey('sess_test', 'ex_items'): const ExchangeAnnotation(
          tags: ['bug'],
        ),
        annotationKey('sess_test', 'ex_orders'): const ExchangeAnnotation(
          tags: ['bug', 'auth'],
        ),
      };
    final client = _FakeClient()
      ..storedExchanges = _filterRows()
      ..searchResults = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source, annotationStore: store);

    await tester.enterText(
      find.byKey(const ValueKey('capture-search')),
      'items',
    );
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump();
    await tester.pump();
    expect(source.searching, isTrue);

    await tester.tap(find.byKey(const ValueKey('filter-tag-bug')));
    await tester.pump();
    expect(find.text('2 / 3'), findsOneWidget);
    expect(find.textContaining('/health'), findsNothing);

    // Clear only the tag dimension from the palette; the search stays.
    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyK);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyK);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();
    final paletteSearch = find.byKey(const ValueKey('command-palette-search'));
    await tester.enterText(paletteSearch, 'clear tag');
    await tester.pump();
    expect(find.text('Clear tag filters'), findsOneWidget);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('command-palette')), findsNothing);
    expect(find.text('3 / 3'), findsOneWidget);
    expect(source.searching, isTrue);
    expect(find.textContaining('/items'), findsWidgets);

    await tester.tap(find.byKey(const ValueKey('capture-search-clear')));
    await tester.pump();
    await tester.pump();
  });

  testWidgets('tag chips update when notes and tags are edited', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final store = _MemoryAnnotationStore()
      ..saved = {
        annotationKey('sess_test', 'ex_notes'): const ExchangeAnnotation(
          tags: ['bug'],
        ),
      };
    final client = _FakeClient()
      ..storedExchanges = [
        StoredExchange(
          id: 'ex_notes',
          startedAtUnixMs: Int64(1764342000000),
          method: 'GET',
          url: 'https://api.example.com/notes',
          status: 200,
          durationMs: Int64(12),
        ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await _pumpLive(tester, source, annotationStore: store);
    expect(find.text('bug 1'), findsOneWidget);

    await _openRow(tester);
    await tester.tap(find.text('Overview'));
    await tester.pump();

    await tester.enterText(
      find.byKey(const ValueKey('notes-tags')),
      'regression',
    );
    final save = find.byKey(const ValueKey('notes-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pump();
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 100)),
    );
    await tester.pump();

    expect(find.text('bug 1'), findsNothing);
    expect(find.text('regression 1'), findsOneWidget);
    expect(store.saved.values.single.tags, ['regression']);
  });

  testWidgets('selection is kept when visible and cleared when filtered out', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.textContaining('/items'));
    await tester.pump();
    await tester.pump();
    expect(source.selected, 0);

    // A filter that excludes the selection clears it.
    await tester.tap(find.byKey(const ValueKey('filter-method-post')));
    await tester.pump();
    expect(source.selected, -1);
    expect(find.text('No request selected'), findsOneWidget);

    // Selecting a visible row and applying a filter it still matches keeps it.
    await tester.tap(find.textContaining('/orders'));
    await tester.pump();
    await tester.pump();
    expect(source.selected, 1);

    await tester.tap(find.byKey(const ValueKey('filter-status-serverError')));
    await tester.pump();
    expect(source.selected, 1);
    expect(find.textContaining('/orders'), findsWidgets);

    // Switching to a filter that hides it clears the selection again.
    await tester.tap(find.byKey(const ValueKey('filter-method-get')));
    await tester.pump();
    expect(source.selected, -1);
    expect(find.text('No request selected'), findsOneWidget);

    // Clearing does not silently resurrect the old selection.
    await tester.tap(find.byKey(const ValueKey('capture-filter-clear')));
    await tester.pump();
    expect(source.selected, -1);
    expect(find.textContaining('/items'), findsOneWidget);
  });

  testWidgets('Up/Down step through the filtered rows only', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('filter-method-get')));
    await tester.pump();
    expect(source.selected, -1);

    // Indices 0 and 2 are GET; the POST at index 1 is skipped.
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 0);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 2);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    expect(source.selected, 2, reason: 'clamped at the last visible row');
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowUp);
    await tester.pump();
    expect(source.selected, 0);
  });

  testWidgets('saved views save, apply and delete through a temp store', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final directory = Directory.systemTemp.createTempSync('htk-views-widget');
    addTearDown(() {
      if (directory.existsSync()) directory.deleteSync(recursive: true);
    });
    final path = '${directory.path}/.htk/views.json';

    final client = _FakeClient()..storedExchanges = _filterRows();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source, viewsPath: path));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('filter-method-post')));
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('capture-host-filter')),
      'api.example.com',
    );
    await tester.pump();
    expect(find.text('1 / 3'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('capture-views')));
    await tester.pump();
    expect(find.text('SAVED VIEWS'), findsOneWidget);
    expect(find.text('No saved views yet'), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('capture-view-name')),
      'API orders',
    );
    await tester.tap(find.byKey(const ValueKey('capture-view-save')));
    await tester.pump();
    await tester.pump();

    expect(find.text('API orders'), findsOneWidget);
    expect(File(path).existsSync(), isTrue);
    expect(File(path).readAsStringSync(), contains('API orders'));
    expect(File(path).readAsStringSync(), contains('api.example.com'));

    await tester.tap(find.byKey(const ValueKey('capture-views-close')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('capture-filter-clear')));
    await tester.pump();
    expect(find.text('3 / 3'), findsOneWidget);

    // Re-opening and applying restores the saved host/method filter.
    await tester.tap(find.byKey(const ValueKey('capture-views')));
    await tester.pump();
    await tester.tap(
      find.byKey(const ValueKey('capture-view-apply-API orders')),
    );
    await tester.pump();
    expect(find.text('1 / 3'), findsOneWidget);
    expect(find.textContaining('/orders'), findsOneWidget);
    expect(find.textContaining('/items'), findsNothing);

    // Delete persists the empty list.
    await tester.tap(find.byKey(const ValueKey('capture-views')));
    await tester.pump();
    await tester.tap(
      find.byKey(const ValueKey('capture-view-delete-API orders')),
    );
    await tester.pump();
    await tester.pump();
    expect(find.text('No saved views yet'), findsOneWidget);
    expect(File(path).readAsStringSync(), isNot(contains('API orders')));
  });

  test('search forwards filters and pages without duplicates', () async {
    final client = _FakeClient()
      ..searchResults = [
        for (var i = 149; i >= 0; i--)
          StoredExchange(
            id: 'ex_$i',
            startedAtUnixMs: Int64(1764342000000 + i * 1000),
            method: 'GET',
            url: 'https://api.example.com/item/$i',
            status: 404,
            durationMs: Int64(12),
            responseBodyBytes: Int64(5),
          ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await source.search(
      'api',
      filter: const CaptureFilter(
        method: CaptureMethodFilter.get,
        status: CaptureStatusFilter.clientError,
        host: 'api.example',
      ),
    );
    expect(client.lastSearchQuery, 'api');
    expect(client.lastSearchMethod, 'GET');
    expect(client.lastSearchStatusClass, 4);
    expect(client.lastSearchHostContains, 'api.example');
    expect(client.lastSearchSessionId, '', reason: 'searches the whole store');
    expect(client.lastSearchOffset, 0);
    expect(client.lastSearchLimit, 100);
    expect(source.rows, hasLength(100));
    expect(source.searchLoaded, 100);
    expect(source.searchTotal, 150);
    expect(source.hasMoreSearch, isTrue);
    expect(source.rows.first.time, isNotEmpty);
    expect(source.rows.first.host, 'api.example.com');

    await source.select(10);
    final selectedId = source.selectedId;
    await source.loadMoreSearch();
    expect(client.lastSearchOffset, 100);
    expect(source.rows, hasLength(150));
    expect(source.searchLoaded, 150);
    expect(source.selectedId, selectedId, reason: 'selection stays on its row');
    final ids = source.rows.map((row) => row.path).toList();
    expect(ids.toSet().length, ids.length, reason: 'no duplicate rows');
    expect(source.hasMoreSearch, isFalse);

    await source.clearSearch();
    expect(source.searching, isFalse);
    expect(source.searchTotal, 0);
    expect(source.rows, isEmpty, reason: 'no stored session fixtures');

    source.dispose();
  });

  testWidgets('search UI forwards active filters and loads more results', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..storedExchanges = _storedRows(1)
      ..searchResults = [
        for (var i = 149; i >= 0; i--)
          StoredExchange(
            id: 'ex_$i',
            startedAtUnixMs: Int64(1764342000000 + i * 1000),
            method: 'GET',
            url: 'https://api.example.com/item/$i',
            status: 404,
            durationMs: Int64(12),
            responseBodyBytes: Int64(5),
          ),
      ];
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('filter-method-get')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('filter-status-clientError')));
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('capture-host-filter')),
      'api.example',
    );
    await tester.pump();
    await tester.enterText(find.byKey(const ValueKey('capture-search')), 'api');
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump();
    await tester.pump();

    expect(client.lastSearchMethod, 'GET');
    expect(client.lastSearchStatusClass, 4);
    expect(client.lastSearchHostContains, 'api.example');
    expect(find.text('100 of 150 matches'), findsWidgets);
    expect(find.byKey(const ValueKey('search-load-more')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('search-load-more')));
    await tester.pump();
    await tester.pump();
    expect(client.lastSearchOffset, 100);
    expect(find.text('150 of 150 matches'), findsWidgets);
    expect(find.byKey(const ValueKey('search-load-more')), findsNothing);
  });

  test('session history loads older pages above the newest page', () async {
    final client = _FakeClient()
      ..paginateSessions = true
      ..storedExchanges = _storedRows(1200);
    final source = LiveCaptureSource(client);
    await source.start();

    expect(client.sessionOffsets, [0]);
    expect(source.rows, hasLength(500));
    expect(source.sessionTotal, 1200);
    expect(source.sessionLoaded, 500);
    expect(source.hasOlderSession, isTrue);
    expect(source.rows.first.path, '/item/700');

    await source.select(10);
    final selectedId = source.selectedId;
    await source.loadOlderSession();
    expect(client.sessionOffsets, [0, 500]);
    expect(source.rows, hasLength(1000));
    expect(source.sessionLoaded, 1000);
    expect(source.selectedId, selectedId);
    expect(source.rows.first.path, '/item/200');

    await source.loadOlderSession();
    expect(client.sessionOffsets, [0, 500, 1000]);
    expect(source.rows, hasLength(1200));
    expect(source.hasOlderSession, isFalse);
    expect(
      source.rows.map((row) => row.path).toList(),
      orderedEquals([for (var i = 0; i < 1200; i++) '/item/$i']),
    );

    source.dispose();
  });

  test('jumpToSession loads the pages that hold the target row', () async {
    final client = _FakeClient()
      ..paginateSessions = true
      ..storedExchanges = _storedRows(1200);
    final source = LiveCaptureSource(client);
    await source.start();
    expect(source.sessionLoaded, 500);

    // Row 100 (0-based 99) lives in the oldest page, so every older page is
    // needed before it can be selected.
    final jumped = await source.jumpToSession(100);
    expect(jumped, isTrue);
    expect(client.sessionOffsets, [0, 500, 1000]);
    expect(source.sessionLoaded, 1200);
    expect(source.selected, 99);
    expect(source.selectedExchange?.path, '/item/99');
    expect(source.hasOlderSession, isFalse);

    source.dispose();
  });

  test('jumpToSession selects a row already in the newest page', () async {
    final client = _FakeClient()
      ..paginateSessions = true
      ..storedExchanges = _storedRows(1200);
    final source = LiveCaptureSource(client);
    await source.start();

    // Row 1100 is in the newest 500 rows; no older page is required.
    final jumped = await source.jumpToSession(1100);
    expect(jumped, isTrue);
    expect(client.sessionOffsets, [0]);
    expect(source.selected, 399);
    expect(source.selectedExchange?.path, '/item/1099');

    source.dispose();
  });

  test('jumpToSession validates the 1-based range', () async {
    final client = _FakeClient()
      ..paginateSessions = true
      ..storedExchanges = _storedRows(700);
    final source = LiveCaptureSource(client);
    await source.start();

    expect(await source.jumpToSession(0), isFalse);
    expect(await source.jumpToSession(701), isFalse);
    expect(await source.jumpToSession(-3), isFalse);
    expect(client.sessionOffsets, [0]);
    expect(source.selected, -1);

    source.dispose();
  });

  test('jumpToSession does not intermix with a newer session switch', () async {
    final client = _FakeClient()
      ..paginateSessions = true
      ..storedExchanges = _storedRows(1200);
    final source = LiveCaptureSource(client);
    await source.start();

    final jump = source.jumpToSession(100);
    // Drop the selection while the older-page request is in flight.
    await source.selectSession('sess_test');
    expect(await jump, isFalse);
    expect(source.selected, -1);

    source.dispose();
  });

  testWidgets('imports a HAR from the session picker', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.text('test'));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('session-import-har')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('har-import-page')), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('har-import-source')),
      '{"log":{"version":"1.2","entries":[]}}',
    );
    await tester.enterText(
      find.byKey(const ValueKey('har-import-name')),
      'Imported',
    );
    await tester.tap(find.byKey(const ValueKey('har-import-submit')));
    await tester.pumpAndSettle();
    await tester.pump();

    expect(client.lastImportedHar, contains('"log"'));
    expect(client.lastImportedName, 'Imported');
    // The imported session is selected and the capture view is restored.
    expect(find.byKey(const ValueKey('har-import-page')), findsNothing);
    expect(find.textContaining('requests'), findsWidgets);
  });

  testWidgets('session history offers Load older at the top of the list', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..paginateSessions = true
      ..storedExchanges = _storedRows(700);
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('session-load-older')), findsOneWidget);
    expect(find.text('500 of 700 stored requests'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-load-older')));
    await tester.pump();
    await tester.pump();

    expect(client.sessionOffsets, [0, 500]);
    expect(source.sessionLoaded, 700);
    expect(find.byKey(const ValueKey('session-load-older')), findsNothing);
  });

  testWidgets('session history jumps to a request and reveals it', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..paginateSessions = true
      ..storedExchanges = _storedRows(700);
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('session-jump')), findsOneWidget);
    expect(find.text('of 700'), findsOneWidget);

    await tester.enterText(find.byKey(const ValueKey('session-jump')), '650');
    await tester.tap(find.byKey(const ValueKey('session-jump-go')));
    await tester.pumpAndSettle();
    await tester.pump();
    await tester.pump();

    expect(client.sessionOffsets, [0]);
    expect(source.sessionLoaded, 500);
    expect(source.selected, 449);
    expect(source.selectedExchange?.path, '/item/649');
    // The row is scrolled into view, not merely selected.
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('capture-list')),
        matching: find.textContaining('/item/649'),
      ),
      findsOneWidget,
    );
  });

  testWidgets('Stop and New session control the recording session', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _storedRows(2);
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('session-stop')), findsOneWidget);
    expect(find.byKey(const ValueKey('session-new')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-stop')));
    await tester.pumpAndSettle();
    await tester.pump();
    await tester.pump();

    expect(client.stopSessionCalls, 1);
    expect(client.lastStoppedSessionId, 'sess_test');
    expect(client.sessions.single.endedAtUnixMs > 0, isTrue);
    expect(source.error, isNull);
    expect(source.activeSessionId, isNull);
    expect(source.recording, isFalse);
    // Rows stay visible and the header reports the closed session.
    expect(source.rows, hasLength(2));
    expect(find.byKey(const ValueKey('session-state-closed')), findsOneWidget);
    expect(find.byKey(const ValueKey('session-stop')), findsNothing);

    // No active session: New starts immediately, without a confirmation.
    await tester.tap(find.byKey(const ValueKey('session-new')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('session-new-confirm')), findsNothing);
    expect(client.startSessionCalls, 2);
    expect(source.activeSessionId, 'sess_test_2');
    expect(source.recording, isTrue);
    expect(find.byKey(const ValueKey('session-stop')), findsOneWidget);
  });

  testWidgets('New session confirms before stopping an active session', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('session-new')));
    await tester.pump();
    expect(find.byKey(const ValueKey('session-new-confirm')), findsOneWidget);
    expect(find.textContaining('“test”'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('session-new-confirm-cancel')));
    await tester.pump();
    expect(find.byKey(const ValueKey('session-new-confirm')), findsNothing);
    expect(client.stopSessionCalls, 0);
    expect(source.activeSessionId, 'sess_test');

    await tester.tap(find.byKey(const ValueKey('session-new')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('session-new-confirm-yes')));
    await tester.pumpAndSettle();

    expect(client.stopSessionCalls, 1);
    expect(client.startSessionCalls, 2);
    expect(source.activeSessionId, 'sess_test_2');
    expect(find.byKey(const ValueKey('session-new-confirm')), findsNothing);
  });

  testWidgets('palette New/Stop session act on the active session', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await _sendKeyCommand(tester, LogicalKeyboardKey.keyK);
    await tester.enterText(
      find.byKey(const ValueKey('command-palette-search')),
      'new session',
    );
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    // The palette closes and the confirmation asks before stopping.
    expect(find.byKey(const ValueKey('session-new-confirm')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('session-new-confirm-cancel')));
    await tester.pump();

    await _sendKeyCommand(tester, LogicalKeyboardKey.keyK);
    await tester.enterText(
      find.byKey(const ValueKey('command-palette-search')),
      'stop session',
    );
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();

    expect(client.stopSessionCalls, 1);
    expect(source.activeSessionId, isNull);
    expect(source.recording, isFalse);
    expect(find.byKey(const ValueKey('session-state-closed')), findsOneWidget);
  });

  testWidgets('palette Open setup opens the System page', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await _sendKeyCommand(tester, LogicalKeyboardKey.keyK);
    await tester.enterText(
      find.byKey(const ValueKey('command-palette-search')),
      'open setup',
    );
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('system-page')), findsOneWidget);
  });

  testWidgets('settings load, validate and save through the daemon', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 1100);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..settingsJson =
          '{"max_sessions":12,"max_session_exchanges":900,'
          '"max_frame_payload_bytes":1024,"max_exchange_payload_bytes":2048,'
          '"pause_timeout_secs":30,"h3_listen":"off",'
          '"upstream_cas":["/tmp/ca.pem"],"max_body_bytes":4096}';
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-settings')));
    await tester.pump();
    await tester.pump();

    String fieldText(String key) => tester
        .widget<HtkTextField>(
          find.descendant(
            of: find.byKey(ValueKey(key)),
            matching: find.byType(HtkTextField),
          ),
        )
        .controller
        .text;

    expect(fieldText('settings-max-sessions'), '12');
    expect(fieldText('settings-upstream-cas'), '/tmp/ca.pem');
    expect(fieldText('settings-h3-listen'), 'off');

    await tester.enterText(
      find.descendant(
        of: find.byKey(const ValueKey('settings-max-sessions')),
        matching: find.byType(HtkTextField),
      ),
      '9',
    );
    await tester.enterText(
      find.descendant(
        of: find.byKey(const ValueKey('settings-h3-listen')),
        matching: find.byType(HtkTextField),
      ),
      '127.0.0.1:9443',
    );
    await tester.ensureVisible(find.byKey(const ValueKey('settings-save')));
    await tester.tap(find.byKey(const ValueKey('settings-save')));
    await tester.pump();
    await tester.pump();

    final saved = jsonDecode(client.lastSettingsJson!) as Map;
    expect(saved['max_sessions'], 9);
    expect(saved['h3_listen'], '127.0.0.1:9443');
    expect(saved['max_session_exchanges'], 900);
    expect(find.textContaining('Restart the daemon'), findsOneWidget);

    // Invalid values are rejected locally without a second write.
    await tester.enterText(
      find.descendant(
        of: find.byKey(const ValueKey('settings-pause-timeout')),
        matching: find.byType(HtkTextField),
      ),
      '0',
    );
    final writes = client.lastSettingsJson;
    await tester.tap(find.byKey(const ValueKey('settings-save')));
    await tester.pump();
    expect(client.lastSettingsJson, writes);
    expect(find.byKey(const ValueKey('settings-error')), findsOneWidget);
  });

  testWidgets('diagnostics copy and export redact secrets and paths', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final root = Directory.systemTemp.createTempSync('htk-diag-widget');
    addTearDown(() => root.deleteSync(recursive: true));
    final appLog = File('${root.path}/app.log')
      ..writeAsStringSync('boot ok\ndaemon token=app-secret\n');
    final daemonLog = File('${root.path}/daemon.managed.log')
      ..writeAsStringSync(
        'proxy listening\nAuthorization: Bearer daemon-secret\n',
      );

    final clipboardCalls = <MethodCall>[];
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') clipboardCalls.add(call);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    final client = _FakeClient()
      ..settingsJson =
          '{"max_sessions":50,"daemon_token":"settings-secret",'
          '"upstream_cas":["/Users/tester/.htk/ca.pem"]}';
    final source = LiveCaptureSource(client);
    await source.start();
    final supervisor = _FakeSupervisor(logPath: daemonLog.path);

    await tester.pumpWidget(
      _liveScreen(
        source,
        supervisor: supervisor,
        diagnosticsDirectory: '${root.path}/Downloads',
        appLogPath: appLog.path,
      ),
    );
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-settings')));
    await tester.pump();
    await tester.pump();

    await tester.ensureVisible(
      find.byKey(const ValueKey('settings-copy-diagnostics')),
    );
    // File I/O needs the real event loop, so drive the action inside runAsync.
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const ValueKey('settings-copy-diagnostics')));
      for (var i = 0; i < 100 && clipboardCalls.isEmpty; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pump();
    await tester.pump();

    expect(clipboardCalls, hasLength(1));
    final copied = (clipboardCalls.single.arguments as Map)['text'] as String;
    expect(copied, contains('HTK diagnostics'));
    expect(copied, contains('App: $htkAppVersion (build $htkAppBuildNumber)'));
    expect(copied, contains('Daemon state: Managed by HTK'));
    expect(copied, contains('App log: ${appLog.path}'));
    expect(copied, contains('Daemon log: ${daemonLog.path}'));
    expect(copied, contains('boot ok'));
    expect(copied, contains('proxy listening'));
    expect(copied, contains('"max_sessions": 50'));
    expect(copied, contains('[redacted]'));
    expect(copied, isNot(contains('app-secret')));
    expect(copied, isNot(contains('daemon-secret')));
    expect(copied, isNot(contains('settings-secret')));
    expect(
      find.byKey(const ValueKey('settings-diagnostics-status')),
      findsOneWidget,
    );
    expect(find.textContaining('copied to the clipboard'), findsOneWidget);

    final downloads = Directory('${root.path}/Downloads');
    await tester.ensureVisible(
      find.byKey(const ValueKey('settings-export-diagnostics')),
    );
    await tester.runAsync(() async {
      await tester.tap(
        find.byKey(const ValueKey('settings-export-diagnostics')),
      );
      for (var i = 0; i < 100; i++) {
        if (downloads.existsSync() &&
            downloads.listSync().whereType<File>().isNotEmpty) {
          break;
        }
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pump();
    await tester.pump();

    final files = downloads.listSync().whereType<File>().toList();
    expect(files, hasLength(1));
    expect(
      files.single.path,
      matches(RegExp(r'htk-diagnostics-\d{8}T\d{6}Z\.txt$')),
    );
    final exported = files.single.readAsStringSync();
    expect(exported, contains('HTK diagnostics'));
    expect(exported, isNot(contains('daemon-secret')));
    expect(exported, isNot(contains('settings-secret')));
    expect(find.textContaining('Saved ${files.single.path}'), findsOneWidget);
  });

  testWidgets('restart daemon shows busy then reconnects', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final first = LiveCaptureSource(client);
    await first.start();
    var connects = 0;
    final supervisor = _FakeSupervisor(
      logPath: '${Directory.systemTemp.path}/htk-restart-widget.log',
    )..pending = Completer<DaemonRestartResult>();

    await tester.pumpWidget(
      _liveScreen(
        first,
        supervisor: supervisor,
        connect: () async {
          connects++;
          if (connects == 1) return first;
          final next = LiveCaptureSource(_FakeClient());
          await next.start();
          return next;
        },
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(connects, 1);

    await tester.tap(find.byKey(const ValueKey('rail-settings')));
    await tester.pump();
    await tester.pump();
    await tester.ensureVisible(
      find.byKey(const ValueKey('settings-restart-daemon')),
    );
    await tester.tap(find.byKey(const ValueKey('settings-restart-daemon')));
    await tester.pump();

    expect(supervisor.restarts, 1);
    expect(
      find.byKey(const ValueKey('settings-restart-spinner')),
      findsOneWidget,
    );

    supervisor.pending!.complete(
      const DaemonRestartResult(
        restarted: true,
        owned: true,
        message: 'Started bundled daemon htk on 127.0.0.1:8090.',
      ),
    );
    await tester.pump();
    await tester.pump();
    await tester.pump();
    await tester.pump();

    expect(
      find.byKey(const ValueKey('settings-restart-spinner')),
      findsNothing,
    );
    expect(find.textContaining('Started bundled daemon'), findsOneWidget);
    expect(connects, 2);
  });

  testWidgets('external daemon restart is refused in Settings and System', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    var connects = 0;
    final supervisor = _FakeSupervisor(
      logPath: '${Directory.systemTemp.path}/htk-external-widget.log',
      result: const DaemonRestartResult(
        restarted: false,
        external: true,
        message:
            'The daemon at 127.0.0.1:8090 was started outside HTK. HTK does '
            'not stop external daemons; quit it from its own terminal or app, '
            'then use Retry.',
      ),
    );

    await tester.pumpWidget(
      _liveScreen(
        source,
        supervisor: supervisor,
        connect: () async {
          connects++;
          return source;
        },
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(connects, 1);

    await tester.tap(find.byKey(const ValueKey('rail-settings')));
    await tester.pump();
    await tester.pump();
    await tester.ensureVisible(
      find.byKey(const ValueKey('settings-restart-daemon')),
    );
    await tester.tap(find.byKey(const ValueKey('settings-restart-daemon')));
    await tester.pump();
    await tester.pump();

    expect(supervisor.restarts, 1);
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('settings-restart-status')))
          .data,
      contains('outside HTK'),
    );
    // An external daemon must not trigger a reconnect/kill cycle.
    expect(connects, 1);

    await tester.tap(find.byKey(const ValueKey('rail-system')));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('system-restart-daemon')));
    await tester.pump();
    await tester.pump();

    expect(supervisor.restarts, 2);
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('system-restart-status')))
          .data,
      contains('outside HTK'),
    );
    expect(connects, 1);
  });

  testWidgets('shows a connecting indicator instead of the first gRPC error', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..statusFailures = 1;
    final source = LiveCaptureSource(client);
    await tester.pumpWidget(
      _liveScreen(
        source,
        connect: () async {
          await source.start();
          return source;
        },
      ),
    );
    await tester.pump();
    await tester.pump();

    // First attempt failed; the retry is ~1s away, so show Connecting rather
    // than flashing the gRPC error.
    expect(find.byKey(const ValueKey('daemon-connecting')), findsOneWidget);
    expect(find.textContaining('daemon offline'), findsNothing);

    await tester.pump(const Duration(milliseconds: 1100));
    await tester.pump();
    expect(source.connected, isTrue);
    expect(find.byKey(const ValueKey('daemon-connecting')), findsNothing);
  });

  testWidgets('reconnects with exponential backoff and stops on dispose', (
    tester,
  ) async {
    final client = _FakeClient()..statusFailures = 3;
    final source = LiveCaptureSource(client);
    await source.start();
    expect(source.connected, isFalse);
    expect(source.reconnecting, isTrue);
    expect(client.statusCalls, 1);

    // 1 s → attempt 2 fails, 2 s → attempt 3 fails, 4 s → attempt 4 works.
    await tester.pump(const Duration(milliseconds: 999));
    expect(client.statusCalls, 1);
    await tester.pump(const Duration(milliseconds: 2));
    expect(client.statusCalls, 2);
    await tester.pump(const Duration(milliseconds: 1100));
    expect(client.statusCalls, 2);
    await tester.pump(const Duration(milliseconds: 1000));
    expect(client.statusCalls, 3);
    await tester.pump(const Duration(milliseconds: 2100));
    expect(client.statusCalls, 3);
    await tester.pump(const Duration(milliseconds: 2000));
    await tester.pump();
    expect(client.statusCalls, 4);
    expect(source.connected, isTrue);
    expect(source.reconnecting, isFalse);
    expect(source.sessionId, 'sess_test');

    // A drop after the stream closes schedules another reattach.
    client.statusFailures = 10;
    await client.controller.close();
    await tester.pump();
    expect(source.connected, isFalse);
    expect(source.reconnecting, isTrue);
    source.dispose();
    final calls = client.statusCalls;
    await tester.pump(const Duration(seconds: 60));
    expect(client.statusCalls, calls, reason: 'no retries after dispose');
  });

  testWidgets('cold start shows Starting, not the first connect gRPC error', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final dir = Directory.systemTemp.createTempSync('htk-cold-start-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final bundle = '${dir.path}/HTK.app';
    File('$bundle/Contents/Resources/bin/htk').createSync(recursive: true);
    var probes = 0;
    final ready = Completer<bool>();
    final supervisor = DaemonSupervisor(
      resolvedExecutable: '$bundle/Contents/MacOS/htk_desktop',
      environment: {'HOME': dir.path},
      home: dir.path,
      startProcess: (executable, arguments) async => _FakeDaemonProcess(4242),
      probePort: (host, port) async {
        probes++;
        // First probe: nothing is listening yet. Readiness then waits for the
        // test, keeping the supervisor in its starting state.
        return probes == 1 ? false : ready.future;
      },
      runProcess: (executable, arguments) async =>
          ProcessResult(0, 0, 'htk 0.1.0\n', ''),
      logPath: '${dir.path}/daemon.managed.log',
      readinessPollInterval: const Duration(milliseconds: 1),
    );
    addTearDown(supervisor.dispose);

    // The first connect races the daemon and fails; the second succeeds.
    final offlineClient = _FakeClient()..statusFailures = 100;
    final offline = LiveCaptureSource(offlineClient);
    final client = _FakeClient();
    final online = LiveCaptureSource(client);
    await online.start();
    var calls = 0;

    // Match the app: the supervisor begins its attempt before the first frame.
    final starting = supervisor.ensureRunning();
    await tester.pumpWidget(
      _liveScreen(
        online,
        supervisor: supervisor,
        connect: () async {
          calls++;
          if (calls == 1) {
            await offline.start();
            return offline;
          }
          return online;
        },
      ),
    );
    await tester.pump();
    await tester.pump();

    // The failed first attempt must not flash its gRPC error.
    expect(find.textContaining('daemon offline'), findsNothing);
    expect(find.textContaining('Starting htk daemon'), findsOneWidget);

    // The bundled daemon becomes ready and the screen retries once.
    ready.complete(true);
    await starting;
    await tester.pump();
    await tester.pump();
    await tester.pump();

    expect(calls, 2);
    expect(find.textContaining('daemon offline'), findsNothing);
    expect(find.textContaining('Starting htk daemon'), findsNothing);
    expect(find.textContaining('capture'), findsWidgets);
    expect(online.connected, isTrue);
  });

  testWidgets('switches dark/light from Settings and the rail', (tester) async {
    tester.view.physicalSize = const Size(1440, 1000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final dir = Directory.systemTemp.createTempSync('htk-theme-widget-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final store = AppearanceStore(path: '${dir.path}/ui.json');
    final appearance = AppearanceController(
      mode: AppThemeMode.dark,
      store: store,
    );
    addTearDown(appearance.dispose);

    final source = LiveCaptureSource(_FakeClient());
    await source.start();

    await tester.pumpWidget(_liveScreen(source, appearance: appearance));
    await tester.pump();
    await tester.pump();

    // The rail toggle switches to light immediately.
    await tester.tap(find.byKey(const ValueKey('rail-appearance')));
    await tester.pump();
    expect(appearance.mode, AppThemeMode.light);

    // Settings offers all three choices; System follows the platform.
    await tester.tap(find.byKey(const ValueKey('rail-appearance')));
    await tester.pump();
    expect(appearance.mode, AppThemeMode.dark);

    await tester.tap(find.byKey(const ValueKey('rail-settings')));
    await tester.pump();
    await tester.pump();

    await tester.ensureVisible(
      find.byKey(const ValueKey('settings-theme-system')),
    );
    await tester.tap(find.byKey(const ValueKey('settings-theme-system')));
    await tester.pump();
    expect(appearance.mode, AppThemeMode.system);

    await tester.ensureVisible(
      find.byKey(const ValueKey('settings-theme-light')),
    );
    await tester.tap(find.byKey(const ValueKey('settings-theme-light')));
    await tester.pump();
    expect(appearance.mode, AppThemeMode.light);
  });

  testWidgets('tooltips attach inside the real HtkApp shell', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final dir = Directory.systemTemp.createTempSync('htk-app-shell-tip-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final source = LiveCaptureSource(_FakeClient());
    await source.start();
    final appearance = AppearanceController();
    addTearDown(appearance.dispose);

    // HtkApp mounts content inside the Navigator route, where Overlay exists.
    await tester.pumpWidget(
      HtkApp(
        appearance: appearance,
        home: LiveCaptureScreen(
          connect: () async => source,
          system: _FakeSystem(),
          monacoEnabled: false,
          viewsPath: '${dir.path}/views.json',
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await gesture.addPointer(location: Offset.zero);
    await tester.pump();
    await gesture.moveTo(
      tester.getCenter(find.byKey(const ValueKey('rail-pause'))),
    );
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();

    expect(find.text('Paused exchanges'), findsOneWidget);
    await gesture.removePointer();
  });

  testWidgets('rail buttons explain themselves on hover', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final source = LiveCaptureSource(_FakeClient());
    await source.start();
    // The production app runs under WidgetsApp; provide its Overlay so the
    // tooltip can attach here too.
    await tester.pumpWidget(
      Directionality(
        textDirection: TextDirection.ltr,
        child: Overlay(
          initialEntries: [OverlayEntry(builder: (_) => _liveScreen(source))],
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await gesture.addPointer(location: Offset.zero);
    await tester.pump();
    await gesture.moveTo(
      tester.getCenter(find.byKey(const ValueKey('rail-capture'))),
    );
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();

    expect(find.text('Capture'), findsOneWidget);
    await gesture.removePointer();
  });

  testWidgets('settings toggles drive the native app shell', (tester) async {
    tester.view.physicalSize = const Size(1440, 1200);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final transport = _FakeShellTransport();
    final shell = AppShell(transport: transport, isMacOS: true);
    addTearDown(shell.dispose);
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(_liveScreen(source, appShell: shell));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('rail-settings')));
    await tester.pump();
    await tester.pump();

    expect(find.text('$htkAppVersion ($htkAppBuildNumber)'), findsOneWidget);

    Future<void> toggle(String key) async {
      final finder = find.descendant(
        of: find.byKey(ValueKey(key)),
        matching: find.byType(HtkToggle),
      );
      await tester.ensureVisible(finder);
      await tester.pump();
      await tester.tap(finder);
      await tester.pump();
      await tester.pump();
    }

    await toggle('settings-menu-bar-mode');
    expect(transport.calls, contains('setMenuBarMode'));
    expect(transport.arguments.last, {'enabled': true});
    expect(shell.state.menuBarMode, isTrue);

    await toggle('settings-close-to-tray');
    expect(transport.calls, contains('setCloseToTray'));
    expect(transport.arguments.last, {'enabled': true});
    expect(shell.state.closeToTray, isTrue);

    await toggle('settings-launch-at-login');
    expect(transport.calls, contains('setLaunchAtLogin'));
    expect(transport.arguments.last, {'enabled': true});
    expect(shell.state.launchAtLogin, isTrue);
  });

  testWidgets('native menu actions route to pause, proxy and quit', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final transport = _FakeShellTransport();
    final shell = AppShell(transport: transport, isMacOS: true);
    addTearDown(shell.dispose);
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    final system = _FakeSystem();

    await tester.pumpWidget(
      _liveScreen(source, system: system, appShell: shell),
    );
    await tester.pump();
    await tester.pump();

    // The screen mirrored its capture state into the menu.
    expect(transport.calls, contains('updateStatus'));

    await transport.emit('pause');
    await tester.pump();
    await tester.pump();
    expect(client.paused, isTrue);
    expect(source.recording, isFalse);

    await transport.emit('resume');
    await tester.pump();
    await tester.pump();
    expect(client.paused, isFalse);
    expect(source.recording, isTrue);

    await transport.emit('toggleProxy');
    await tester.pump();
    await tester.pump();
    expect(system.proxyEnabled, isTrue);

    await transport.emit('quit');
    await tester.pump();
    await tester.pump();
    expect(transport.calls, contains('quit'));
  });

  // -------------------------------------------------------------------------
  // Command palette, section shortcuts, j/k and the shortcut reference.
  // -------------------------------------------------------------------------

  Future<void> sendCommand(WidgetTester tester, LogicalKeyboardKey key) async {
    await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
    await tester.sendKeyDownEvent(key);
    await tester.sendKeyUpEvent(key);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
    await tester.pump();
  }

  testWidgets('Cmd+K opens the palette, filters, runs an action and closes', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _storedRows(3);
    final system = _FakeSystem();
    final source = LiveCaptureSource(client);
    await source.start();
    await tester.pumpWidget(_liveScreen(source, system: system));
    await tester.pump();
    await tester.pump();

    await sendCommand(tester, LogicalKeyboardKey.keyK);
    expect(find.byKey(const ValueKey('command-palette')), findsOneWidget);
    expect(find.text('CAPTURE'), findsOneWidget);
    expect(find.text('Go to Capture'), findsOneWidget);
    // The action carries its shortcut hint chip.
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('palette-action-section-capture')),
        matching: find.text('⌘1'),
      ),
      findsOneWidget,
    );

    // The search field takes focus as the palette opens.
    final search = find.byKey(const ValueKey('command-palette-search'));
    final editable = tester.widget<EditableText>(
      find.descendant(of: search, matching: find.byType(EditableText)),
    );
    expect(editable.focusNode.hasFocus, isTrue);

    await tester.enterText(search, 'trust');
    await tester.pump();
    expect(find.text('Trust CA'), findsOneWidget);
    expect(find.text('Go to Capture'), findsNothing);

    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('command-palette')), findsNothing);
    expect(system.trusted, isTrue);

    // Escape closes the next invocation without running anything.
    await sendCommand(tester, LogicalKeyboardKey.keyK);
    expect(find.byKey(const ValueKey('command-palette')), findsOneWidget);
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    expect(find.byKey(const ValueKey('command-palette')), findsNothing);

    // Cmd+K toggles it closed too.
    await sendCommand(tester, LogicalKeyboardKey.keyK);
    expect(find.byKey(const ValueKey('command-palette')), findsOneWidget);
    await sendCommand(tester, LogicalKeyboardKey.keyK);
    expect(find.byKey(const ValueKey('command-palette')), findsNothing);
  });

  testWidgets('palette Pair a phone opens Devices and starts an offer', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()
      ..remoteStatus = RemoteStatus(enabled: true, listen: '0.0.0.0:8091');
    final system = _FakeSystem();
    final source = LiveCaptureSource(client);
    await source.start();
    await tester.pumpWidget(_liveScreen(source, system: system));
    await tester.pump();
    await tester.pump();

    await sendCommand(tester, LogicalKeyboardKey.keyK);
    final search = find.byKey(const ValueKey('command-palette-search'));
    await tester.enterText(search, 'pair a phone');
    await tester.pump();
    expect(find.text('Pair a phone'), findsOneWidget);

    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('command-palette')), findsNothing);
    expect(find.byKey(const ValueKey('devices-page')), findsOneWidget);
    expect(find.byKey(const ValueKey('pairing-offer')), findsOneWidget);
    expect(find.text('123456'), findsOneWidget);
    expect(client.beginPairingCalls, 1);
  });

  testWidgets('palette arrows skip disabled actions and run the highlight', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final appearance = AppearanceController();
    addTearDown(appearance.dispose);
    final source = LiveCaptureSource(client);
    await source.start();
    await tester.pumpWidget(_liveScreen(source, appearance: appearance));
    await tester.pump();
    await tester.pump();

    await sendCommand(tester, LogicalKeyboardKey.keyK);
    await tester.enterText(
      find.byKey(const ValueKey('command-palette-search')),
      'pause',
    );
    await tester.pump();
    // Initial highlight: Go to Paused exchanges. Down moves to Pause capture.
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump();
    expect(client.paused, isTrue);
    expect(source.recording, isFalse);

    // "theme": Follow system is already active (disabled) and skipped; the
    // initial highlight is dark, one Down reaches light.
    await sendCommand(tester, LogicalKeyboardKey.keyK);
    await tester.enterText(
      find.byKey(const ValueKey('command-palette-search')),
      'theme',
    );
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump();
    expect(appearance.mode, AppThemeMode.light);
  });

  testWidgets('Cmd+1..7 select the rail sections and HAR import', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await sendCommand(tester, LogicalKeyboardKey.digit2);
    expect(find.byKey(const ValueKey('rules-page')), findsOneWidget);

    await sendCommand(tester, LogicalKeyboardKey.digit1);
    expect(find.byKey(const ValueKey('capture-section')), findsOneWidget);

    await sendCommand(tester, LogicalKeyboardKey.digit4);
    await tester.pump();
    expect(find.byKey(const ValueKey('system-page')), findsOneWidget);

    await sendCommand(tester, LogicalKeyboardKey.digit5);
    expect(find.byKey(const ValueKey('devices-page')), findsOneWidget);

    await sendCommand(tester, LogicalKeyboardKey.digit6);
    expect(find.byKey(const ValueKey('settings-page')), findsOneWidget);

    await sendCommand(tester, LogicalKeyboardKey.digit7);
    expect(find.byKey(const ValueKey('har-import-page')), findsOneWidget);
  });

  testWidgets('j/k step rows unless a text field owns focus', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _storedRows(3);
    final source = LiveCaptureSource(client);
    await source.start();
    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.sendKeyEvent(LogicalKeyboardKey.keyJ);
    await tester.pump();
    expect(source.selected, 0);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyJ);
    await tester.pump();
    expect(source.selected, 1);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
    await tester.pump();
    expect(source.selected, 0);

    // Cmd+F moves focus to search: j/k are text, not navigation.
    await sendCommand(tester, LogicalKeyboardKey.keyF);
    final search = find.byKey(const ValueKey('capture-search'));
    final editable = tester.widget<EditableText>(
      find.descendant(of: search, matching: find.byType(EditableText)),
    );
    expect(editable.focusNode.hasFocus, isTrue);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyJ);
    await tester.pump();
    expect(source.selected, 0);

    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.keyJ);
    await tester.pump();
    expect(source.selected, 1);
  });

  testWidgets('? opens the shortcut reference and Escape closes it', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _storedRows(1);
    final source = LiveCaptureSource(client);
    await source.start();
    await tester.pumpWidget(_liveScreen(source));
    await tester.pump();
    await tester.pump();

    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.slash);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
    await tester.pump();

    expect(find.byKey(const ValueKey('shortcuts-help')), findsOneWidget);
    expect(find.text('Open the command palette'), findsOneWidget);

    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    expect(find.byKey(const ValueKey('shortcuts-help')), findsNothing);
  });

  testWidgets('palette is hosted on the real Overlay when one exists', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final client = _FakeClient()..storedExchanges = _storedRows(2);
    final source = LiveCaptureSource(client);
    await source.start();

    await tester.pumpWidget(
      HtkThemeScope(
        brightness: Brightness.dark,
        child: WidgetsApp(
          color: const Color(0xFF0A0B0D),
          debugShowCheckedModeBanner: false,
          pageRouteBuilder: <T>(settings, builder) => PageRouteBuilder<T>(
            settings: settings,
            pageBuilder: (context, _, _) => builder(context),
          ),
          home: LiveCaptureScreen(
            connect: () async => source,
            system: _FakeSystem(),
            monacoEnabled: false,
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();

    await sendCommand(tester, LogicalKeyboardKey.keyK);
    final palette = find.byKey(const ValueKey('command-palette'));
    expect(palette, findsOneWidget);
    expect(
      find.ancestor(of: palette, matching: find.byType(Overlay)),
      findsWidgets,
      reason: 'the palette is an OverlayPortal child, not an inline panel',
    );

    await tester.enterText(
      find.byKey(const ValueKey('command-palette-search')),
      'sessions',
    );
    await tester.pump();
    expect(find.text('Open sessions'), findsOneWidget);

    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    expect(palette, findsNothing);

    // Inside WidgetsApp the palette's Shortcuts sit above the default text
    // editing shortcuts, so arrows move the highlight instead of the caret.
    await sendCommand(tester, LogicalKeyboardKey.keyK);
    await tester.enterText(
      find.byKey(const ValueKey('command-palette-search')),
      'pause',
    );
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    await tester.pump();
    expect(client.paused, isTrue);
  });

  testWidgets('Cmd+8 and the rail open the API page', (tester) async {
    final client = _FakeClient();
    final source = LiveCaptureSource(client);
    await source.start();
    await _pumpLive(tester, source);

    await sendCommand(tester, LogicalKeyboardKey.digit8);
    await tester.pump();
    expect(find.byKey(const ValueKey('api-page')), findsOneWidget);
    expect(find.byKey(const ValueKey('rail-api')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('rail-capture')));
    await tester.pump();
    expect(find.byKey(const ValueKey('api-page')), findsNothing);

    await tester.tap(find.byKey(const ValueKey('rail-api')));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('api-page')), findsOneWidget);

    // The palette exposes the same destination.
    await sendCommand(tester, LogicalKeyboardKey.keyK);
    await tester.enterText(
      find.byKey(const ValueKey('command-palette-search')),
      'go to api',
    );
    await tester.pump();
    expect(find.text('Go to API'), findsOneWidget);
  });

  testWidgets('a captured exchange opens as an API draft with its body', (
    tester,
  ) async {
    final client = _FakeClient();
    client.blobs['req_api'] = Uint8List.fromList(utf8.encode('{"x":1}'));
    client.blobs['res_api'] = Uint8List.fromList(utf8.encode('{}'));
    final source = LiveCaptureSource(client);
    await source.start();

    client.controller.add(
      _started('ex_api', 'POST', 'https://api.example.com/test'),
    );
    client.controller.add(
      CaptureEvent(
        sessionId: 'sess_test',
        sequence: Int64(2),
        headers: ExchangeHeaders(
          exchangeId: 'ex_api',
          statusCode: 200,
          requestHeaders: [
            Header(name: 'content-type', value: 'application/json'),
            Header(name: 'x-test', value: '1'),
            Header(name: 'host', value: 'api.example.com'),
          ],
          responseHeaders: [
            Header(name: 'content-type', value: 'application/json'),
          ],
        ),
      ),
    );
    client.controller.add(
      _completed('ex_api', 200, 2, 'res_api', requestBlobId: 'req_api'),
    );
    await _pumpLive(tester, source);
    await _openRow(tester);

    await tester.tap(find.byKey(const ValueKey('api-send-captured')));
    await tester.pump();
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-page')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-builder')), findsOneWidget);
    final url = tester.widget<EditableText>(
      find.descendant(
        of: find.byKey(const ValueKey('api-url')),
        matching: find.byType(EditableText),
      ),
    );
    expect(url.controller.text, 'https://api.example.com/test');

    await tester.tap(find.byKey(const ValueKey('api-tab-body')));
    await tester.pump();
    final body = tester.widget<EditableText>(
      find.descendant(
        of: find.byKey(const ValueKey('api-body-editor')),
        matching: find.byType(EditableText),
      ),
    );
    expect(body.controller.text, '{"x":1}');
    expect(find.text('JSON'), findsWidgets);
  });
}
