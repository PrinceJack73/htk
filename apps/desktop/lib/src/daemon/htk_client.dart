/// Minimal gRPC client for the HTK2 daemon.
///
/// The daemon speaks gRPC over a Unix socket by default; `grpc-dart` only
/// supports TCP, so the desktop app (Phase 2 spike) connects with
/// `htk daemon --grpc 127.0.0.1:8090` and bearer-token auth.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:fixnum/fixnum.dart';
import 'package:grpc/grpc.dart';

import '../proto/htk.pbgrpc.dart';
import '../platform/platform_paths.dart';
import 'pairing_link.dart';

class HtkClientException implements Exception {
  HtkClientException(this.message);

  final String message;

  @override
  String toString() => 'HtkClientException: $message';
}

/// One page of daemon-side search results plus the total match count.
class ExchangeSearchPage {
  const ExchangeSearchPage({required this.exchanges, required this.total});

  final List<StoredExchange> exchanges;
  final int total;
}

/// One page of session history plus the total exchange count.
class SessionExchangePage {
  const SessionExchangePage({required this.exchanges, required this.total});

  final List<StoredExchange> exchanges;
  final int total;
}

/// WebSocket frames for one exchange plus the counts the Frames tab shows as
/// "N of total". `matched` equals `total` when no payload query was sent.
class WsFramePage {
  const WsFramePage({
    required this.frames,
    required this.total,
    required this.matched,
    this.live = false,
    this.maxPayloadBytes = defaultMaxFramePayloadBytes,
  });

  final List<WebSocketFrame> frames;
  final int total;
  final int matched;

  /// True while the proxy is still relaying the exchange's socket, i.e. while
  /// the frame composer may send.
  final bool live;

  /// Largest payload the daemon accepts in one injected frame.
  final int maxPayloadBytes;
}

/// Mirrors `htk_core::MAX_INJECT_PAYLOAD` (the capture ceiling).
const int defaultMaxFramePayloadBytes = 64 * 1024 * 1024;

/// One frame of a fragmented message sent through `SendWebSocketFrames`.
///
/// The daemon requires exactly one message: the first frame carries text (1) or
/// binary (2), every following frame is a continuation (0), and only the last
/// sets [fin].
class WsFrameSpec {
  const WsFrameSpec({
    required this.opcode,
    required this.payload,
    required this.fin,
  });

  final int opcode;
  final Uint8List payload;
  final bool fin;
}

/// Stored Server-Sent Events for one exchange plus the total event count.
class SseEventPage {
  const SseEventPage({required this.events, required this.total});

  final List<SseEvent> events;
  final int total;
}

/// The client surface the UI depends on; faked in tests.
abstract class CaptureClient {
  Future<DaemonStatus> status();
  Future<ReplayResult> replayExchange(
    String exchangeId, {
    List<(String, String)> headers,
    List<String> removeHeaders,
    Uint8List? body,
  });
  Future<List<Session>> listSessions({int limit});
  Future<SessionExchangePage> sessionExchanges(
    String sessionId, {
    int offset,
    int limit,
  });
  Future<ExchangeSearchPage> searchExchanges(
    String query, {
    String sessionId,
    String method,
    int statusClass,
    String hostContains,
    String protocol,
    int offset,
    int limit,
  });
  Future<List<WebSocketFrame>> wsFrames(String exchangeId, {int limit});

  /// Frames of one exchange filtered by indexed text-payload search. An empty
  /// [query] returns every frame (same as [wsFrames]).
  Future<WsFramePage> searchWsFrames(
    String exchangeId,
    String query, {
    int limit,
  });

  /// Frames plus the tunnel's live state, without a payload search.
  ///
  /// The default keeps older clients working by delegating to [wsFrames] and
  /// reporting a closed tunnel.
  Future<WsFramePage> wsFramePage(String exchangeId, {int limit = 1000}) async {
    final frames = await wsFrames(exchangeId, limit: limit);
    return WsFramePage(
      frames: frames,
      total: frames.length,
      matched: frames.length,
    );
  }

  /// Inject one complete frame into a live tunnel. Returns the captured frame,
  /// or null when it had to wait behind an in-flight fragmented message.
  Future<WebSocketFrame?> sendWsFrame(
    String exchangeId, {
    required bool clientToServer,
    required int opcode,
    required Uint8List payload,
    bool fin = true,
    bool masked = false,
  }) async {
    throw UnsupportedError(
      'SendWebSocketFrame is not supported by this client',
    );
  }

  /// Inject one message, possibly fragmented, into a live tunnel. Returns every
  /// captured frame in wire order (the first carries the reassembled payload).
  ///
  /// The default keeps older clients working for single-frame sends; a
  /// fragmented list requires a client that implements the RPC.
  Future<List<WebSocketFrame>> sendWsFrames(
    String exchangeId, {
    required bool clientToServer,
    required List<WsFrameSpec> frames,
  }) async {
    if (frames.length != 1) {
      throw UnsupportedError(
        'Fragmented SendWebSocketFrames is not supported by this client',
      );
    }
    final frame = frames.single;
    final captured = await sendWsFrame(
      exchangeId,
      clientToServer: clientToServer,
      opcode: frame.opcode,
      payload: frame.payload,
      fin: frame.fin,
      masked: clientToServer,
    );
    return captured == null ? const [] : [captured];
  }

  /// Stored SSE events for one exchange, oldest first.
  Future<SseEventPage> sseEvents(String exchangeId, {int offset, int limit});
  Future<String> getRules();
  Future<String> setRules(String json);
  Future<String> getSettings();
  Future<String> setSettings(String json);
  Future<List<PausedRequest>> listPaused();
  Future<void> resolvePaused(
    String id, {
    required bool continueRequest,
    List<(String, String)> headers,
    Uint8List? body,
    int? status,
  });
  Future<Session> startSession({String name});

  /// Stop the recording session, closing it in the store. An empty
  /// [sessionId] stops whichever session is active.
  Future<Session> stopSession({String sessionId});
  Future<Session> pauseSession();
  Future<Session> resumeSession();
  Future<Session> renameSession(String sessionId, String name);
  Future<void> deleteSession(String sessionId);
  Future<ExportSessionResponse> exportSession(String sessionId);
  Future<Session> importHar(String json, {String name});
  Future<ApiSendResponse> sendApiRequest(String document);

  Future<List<ApiCollectionDocument>> listApiCollections();
  Future<ApiCollectionDocument> saveApiCollection(
    ApiCollectionDocument document,
  );
  Future<void> deleteApiCollection(String id);

  /// Clear the daemon API cookie jar context for a collection/environment id.
  Future<void> clearApiCookies(String id) async {
    throw UnsupportedError('ClearApiCookies is not supported by this client');
  }

  Future<ApiHistoryResponse> listApiHistory({int offset, int limit});
  Future<void> clearApiHistory();
  Stream<CaptureEvent> events({Filter? filter, String sessionId});
  Future<Uint8List> blob(String blobId, {int offset, int length});

  /// Create a one-time pairing offer for a companion. The daemon must have
  /// remote access enabled, otherwise the RPC fails with a clear error.
  Future<PairingOffer> beginPairing({String deviceName, String deviceKind});

  /// Devices already paired with this daemon, newest first.
  Future<List<PairedDevice>> listDevices();

  /// Revoke one device; its access token stops working immediately.
  Future<void> revokeDevice(String deviceId);

  /// Current remote-access listener state, TLS certificate and fingerprint.
  Future<RemoteStatus> getRemoteStatus();

  /// Start, stop or rebind the remote-access listener. Returns the state the
  /// daemon settled on (which may include an error).
  Future<RemoteStatus> setRemoteAccess({required bool enabled, String listen});

  Future<void> close();
}

class HtkClient implements CaptureClient {
  HtkClient._(this._channel, this._token)
    : _stub = CaptureServiceClient(_channel),
      _pairing = PairingServiceClient(_channel);

  final ClientChannel _channel;
  final CaptureServiceClient _stub;
  final PairingServiceClient _pairing;
  final String _token;

  static const defaultHost = '127.0.0.1';
  static const defaultPort = 8090;

  CallOptions get _options =>
      CallOptions(metadata: {'authorization': 'Bearer $_token'});

  /// Connect to a running daemon. Fails fast with [HtkClientException] when
  /// the token is missing; connection errors surface when the first RPC runs.
  static Future<HtkClient> connect({
    String host = defaultHost,
    int port = defaultPort,
    String? tokenPath,
  }) async {
    final token = await _readToken(tokenPath);
    final channel = ClientChannel(
      host,
      port: port,
      options: const ChannelOptions(credentials: ChannelCredentials.insecure()),
    );
    return HtkClient._(channel, token);
  }

  static Future<String> _readToken(String? tokenPath) async {
    final home = userHomeDirectory;
    final path =
        tokenPath ??
        Platform.environment['HTK_TOKEN_FILE'] ??
        (home == null
            ? null
            : '$home${Platform.pathSeparator}.htk'
                  '${Platform.pathSeparator}daemon-token');
    if (path == null) {
      throw HtkClientException(
        'HOME is not set; pass an explicit daemon token path',
      );
    }
    final file = File(path);
    if (!file.existsSync()) {
      throw HtkClientException(
        'No daemon token at $path. Start the daemon with '
        '`htk daemon --grpc $defaultHost:$defaultPort`.',
      );
    }
    final token = (await file.readAsString()).trim();
    if (token.isEmpty) {
      throw HtkClientException('Daemon token at $path is empty');
    }
    return token;
  }

  @override
  Future<DaemonStatus> status() => _stub.getStatus(Empty(), options: _options);

  /// Idempotent while a session is recording.
  @override
  Future<Session> startSession({String name = 'desktop'}) {
    return _stub.startSession(
      StartSessionRequest(name: name),
      options: _options,
    );
  }

  @override
  Future<Session> stopSession({String sessionId = ''}) {
    return _stub.stopSession(
      StopSessionRequest(sessionId: sessionId),
      options: _options,
    );
  }

  @override
  Future<ReplayResult> replayExchange(
    String exchangeId, {
    List<(String, String)> headers = const [],
    List<String> removeHeaders = const [],
    Uint8List? body,
  }) {
    return _stub.replayExchange(
      ReplayExchangeRequest(
        exchangeId: exchangeId,
        overrideHeaders: [
          for (final (name, value) in headers) Header(name: name, value: value),
        ],
        removeHeaders: removeHeaders,
        overrideBodyBytes: body,
      ),
      options: _options,
    );
  }

  @override
  Future<List<Session>> listSessions({int limit = 20}) async {
    final response = await _stub.listSessions(
      ListSessionsRequest(limit: limit),
      options: _options,
    );
    return response.sessions;
  }

  @override
  Future<SessionExchangePage> sessionExchanges(
    String sessionId, {
    int offset = 0,
    int limit = 500,
  }) async {
    final response = await _stub.getSessionExchanges(
      SessionExchangesRequest(
        sessionId: sessionId,
        limit: limit,
        offset: offset,
      ),
      options: _options,
    );
    return SessionExchangePage(
      exchanges: response.exchanges,
      total: response.total.toInt(),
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
    final response = await _stub.searchExchanges(
      SearchExchangesRequest(
        query: query,
        sessionId: sessionId,
        method: method,
        statusClass: statusClass,
        hostContains: hostContains,
        protocol: protocol,
        offset: offset,
        limit: limit,
      ),
      options: _options,
    );
    return ExchangeSearchPage(
      exchanges: response.exchanges,
      total: response.total.toInt(),
    );
  }

  @override
  Future<String> getRules() async {
    final document = await _stub.getRules(GetRulesRequest(), options: _options);
    return document.json;
  }

  @override
  Future<String> setRules(String json) async {
    final document = await _stub.setRules(
      SetRulesRequest(json: json),
      options: _options,
    );
    return document.json;
  }

  @override
  Future<String> getSettings() async {
    final document = await _stub.getSettings(
      GetSettingsRequest(),
      options: _options,
    );
    return document.json;
  }

  @override
  Future<String> setSettings(String json) async {
    final document = await _stub.setSettings(
      SetSettingsRequest(json: json),
      options: _options,
    );
    return document.json;
  }

  @override
  Future<List<PausedRequest>> listPaused() async {
    final response = await _stub.listPaused(
      ListPausedRequest(),
      options: _options,
    );
    return response.requests;
  }

  @override
  Future<void> resolvePaused(
    String id, {
    required bool continueRequest,
    List<(String, String)> headers = const [],
    Uint8List? body,
    int? status,
  }) async {
    await _stub.resolvePaused(
      ResolvePausedRequest(
        id: id,
        action: continueRequest
            ? PauseAction.PAUSE_ACTION_CONTINUE
            : PauseAction.PAUSE_ACTION_ABORT,
        overrideHeaders: [
          for (final (name, value) in headers) Header(name: name, value: value),
        ],
        overrideBody: body,
        overrideStatus: status,
      ),
      options: _options,
    );
  }

  @override
  Future<List<WebSocketFrame>> wsFrames(
    String exchangeId, {
    int limit = 1000,
  }) async {
    final response = await _stub.getWebSocketFrames(
      WebSocketFramesRequest(exchangeId: exchangeId, limit: limit),
      options: _options,
    );
    return response.frames;
  }

  @override
  Future<WsFramePage> searchWsFrames(
    String exchangeId,
    String query, {
    int limit = 1000,
  }) async {
    final response = await _stub.getWebSocketFrames(
      WebSocketFramesRequest(
        exchangeId: exchangeId,
        limit: limit,
        query: query,
      ),
      options: _options,
    );
    return WsFramePage(
      frames: response.frames,
      total: response.total.toInt(),
      matched: response.matched.toInt(),
      live: response.live,
      maxPayloadBytes: _maxPayload(response.maxFramePayloadBytes),
    );
  }

  @override
  Future<WsFramePage> wsFramePage(String exchangeId, {int limit = 1000}) async {
    final response = await _stub.getWebSocketFrames(
      WebSocketFramesRequest(exchangeId: exchangeId, limit: limit),
      options: _options,
    );
    return WsFramePage(
      frames: response.frames,
      total: response.total.toInt(),
      matched: response.matched.toInt(),
      live: response.live,
      maxPayloadBytes: _maxPayload(response.maxFramePayloadBytes),
    );
  }

  static int _maxPayload(int advertised) =>
      advertised > 0 ? advertised : defaultMaxFramePayloadBytes;

  @override
  Future<WebSocketFrame?> sendWsFrame(
    String exchangeId, {
    required bool clientToServer,
    required int opcode,
    required Uint8List payload,
    bool fin = true,
    bool masked = false,
  }) async {
    final response = await _stub.sendWebSocketFrame(
      SendWebSocketFrameRequest(
        exchangeId: exchangeId,
        direction: clientToServer
            ? WebSocketDirection.WEB_SOCKET_DIRECTION_CLIENT_TO_SERVER
            : WebSocketDirection.WEB_SOCKET_DIRECTION_SERVER_TO_CLIENT,
        opcode: opcode,
        payload: payload,
        fin: fin,
        masked: masked,
      ),
      options: _options,
    );
    return response.hasFrame() ? response.frame : null;
  }

  @override
  Future<List<WebSocketFrame>> sendWsFrames(
    String exchangeId, {
    required bool clientToServer,
    required List<WsFrameSpec> frames,
  }) async {
    final response = await _stub.sendWebSocketFrames(
      SendWebSocketFramesRequest(
        exchangeId: exchangeId,
        direction: clientToServer
            ? WebSocketDirection.WEB_SOCKET_DIRECTION_CLIENT_TO_SERVER
            : WebSocketDirection.WEB_SOCKET_DIRECTION_SERVER_TO_CLIENT,
        frames: [
          for (final frame in frames)
            WebSocketFrameSpec(
              opcode: frame.opcode,
              payload: frame.payload,
              fin: frame.fin,
            ),
        ],
      ),
      options: _options,
    );
    return response.frames;
  }

  @override
  Future<SseEventPage> sseEvents(
    String exchangeId, {
    int offset = 0,
    int limit = 10000,
  }) async {
    final response = await _stub.getSseEvents(
      GetSseEventsRequest(exchangeId: exchangeId, offset: offset, limit: limit),
      options: _options,
    );
    return SseEventPage(events: response.events, total: response.total.toInt());
  }

  @override
  Future<Session> pauseSession() {
    return _stub.pauseSession(SessionControlRequest(), options: _options);
  }

  @override
  Future<Session> resumeSession() {
    return _stub.resumeSession(SessionControlRequest(), options: _options);
  }

  @override
  Future<Session> renameSession(String sessionId, String name) {
    return _stub.renameSession(
      RenameSessionRequest(sessionId: sessionId, name: name),
      options: _options,
    );
  }

  @override
  Future<void> deleteSession(String sessionId) async {
    await _stub.deleteSession(
      DeleteSessionRequest(sessionId: sessionId),
      options: _options,
    );
  }

  /// Build a HAR server-side; the result is a stored blob plus its size.
  @override
  Future<ExportSessionResponse> exportSession(String sessionId) {
    return _stub.exportSession(
      ExportSessionRequest(
        sessionId: sessionId,
        format: ExportFormat.EXPORT_FORMAT_HAR,
      ),
      options: _options,
    );
  }

  /// Parse a HAR 1.2 document into a new closed session.
  @override
  Future<Session> importHar(String json, {String name = ''}) {
    return _stub.importHar(
      ImportHarRequest(json: utf8.encode(json), name: name),
      options: _options,
    );
  }

  /// Send one API testing request. The daemon treats the document as an opaque
  /// RequestSpec and reports transport errors inside the response.
  @override
  Future<ApiSendResponse> sendApiRequest(String document) {
    return _stub.sendApiRequest(
      ApiSendRequest(document: document),
      options: _options,
    );
  }

  /// Execute a server-streaming API request. Callers must listen for the
  /// terminal `complete` or `error` event to know when the response finished.
  Stream<ApiStreamEvent> streamApiRequest(String document) {
    return _stub.streamApiRequest(
      ApiSendRequest(document: document),
      options: _options,
    );
  }

  /// Execute a bidirectional-streaming API request. The caller writes an
  /// `open` message (carrying the RequestSpec), any number of `data` messages,
  /// then `close`; the returned stream carries `headers`, `data`, `trailers`,
  /// `error` and a terminal `complete` event.
  Stream<ApiStreamEvent> bidiApiRequest(
    Stream<ApiStreamClientMessage> messages,
  ) {
    return _stub.bidiApiRequest(messages, options: _options);
  }

  @override
  Future<List<ApiCollectionDocument>> listApiCollections() async {
    final response = await _stub.listApiCollections(Empty(), options: _options);
    return response.collections;
  }

  @override
  Future<ApiCollectionDocument> saveApiCollection(
    ApiCollectionDocument document,
  ) {
    return _stub.saveApiCollection(document, options: _options);
  }

  @override
  Future<void> deleteApiCollection(String id) async {
    await _stub.deleteApiCollection(ApiDocumentId(id: id), options: _options);
  }

  @override
  Future<void> clearApiCookies(String id) async {
    await _stub.clearApiCookies(ApiDocumentId(id: id), options: _options);
  }

  @override
  Future<ApiHistoryResponse> listApiHistory({int offset = 0, int limit = 100}) {
    return _stub.listApiHistory(
      ApiHistoryRequest(offset: offset, limit: limit),
      options: _options,
    );
  }

  @override
  Future<void> clearApiHistory() async {
    await _stub.clearApiHistory(Empty(), options: _options);
  }

  @override
  Stream<CaptureEvent> events({Filter? filter, String sessionId = ''}) {
    return _stub.streamEvents(
      StreamEventsRequest(sessionId: sessionId, filter: filter),
      options: _options,
    );
  }

  /// Fetch a stored body. `length == 0` means "to the end".
  @override
  Future<Uint8List> blob(
    String blobId, {
    int offset = 0,
    int length = 0,
  }) async {
    final chunk = await _stub.getBlobRange(
      GetBlobRangeRequest(
        blobId: blobId,
        offset: Int64(offset),
        length: Int64(length),
      ),
      options: _options,
    );
    return Uint8List.fromList(chunk.data);
  }

  @override
  Future<PairingOffer> beginPairing({
    String deviceName = '',
    String deviceKind = '',
  }) {
    return _pairing.beginPairing(
      BeginPairingRequest(deviceName: deviceName, deviceKind: deviceKind),
      options: _options,
    );
  }

  @override
  Future<List<PairedDevice>> listDevices() async {
    final response = await _pairing.listDevices(Empty(), options: _options);
    return response.devices;
  }

  @override
  Future<void> revokeDevice(String deviceId) async {
    await _pairing.revokeDevice(
      RevokeDeviceRequest(deviceId: deviceId),
      options: _options,
    );
  }

  @override
  Future<RemoteStatus> getRemoteStatus() =>
      _pairing.getRemoteStatus(Empty(), options: _options);

  @override
  Future<RemoteStatus> setRemoteAccess({
    required bool enabled,
    String listen = defaultRemoteListen,
  }) {
    return _pairing.setRemoteAccess(
      RemoteAccessRequest(enabled: enabled, listen: listen),
      options: _options,
    );
  }

  @override
  Future<void> close() => _channel.shutdown();
}
