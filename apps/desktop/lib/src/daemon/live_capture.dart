/// Live capture model backed by the daemon event stream.
///
/// Maps `CaptureEvent`s onto the UI's `CapturedExchange` rows and fetches
/// response bodies lazily from the daemon's blob store.
library;

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';

import '../../data/capture_sample.dart';
import '../platform/platform_paths.dart';
import '../proto/htk.pb.dart';
import '../ui/capture_filter.dart';
import 'htk_client.dart';

class _LiveExchange {
  _LiveExchange({
    required this.id,
    required this.method,
    required this.url,
    required this.time,
    required this.tls,
  });

  final String id;
  final String method;
  final String url;
  final String time;
  final bool tls;

  String protocol = 'http/1.1';
  String parentExchangeId = '';
  Map<String, String> requestTrailers = const {};
  Map<String, String> trailers = const {};
  int status = 0;
  int durationMs = 0;
  int dnsMs = 0;
  int connectMs = 0;
  int tlsMs = 0;
  int ttfbMs = 0;
  int downloadMs = 0;
  int responseBytes = 0;
  Map<String, String> requestHeaders = const {};
  Map<String, String> responseHeaders = const {};
  String? responseBlobId;
  String? requestBlobId;

  /// Raw response bytes, kept alongside the rendered [body] for the inspector.
  Uint8List? bodyBytes;
  String? body;
  bool bodyLoading = false;
  String? bodyError;

  /// Raw request bytes, fetched lazily when the request body is inspected.
  Uint8List? requestBodyBytes;
  bool requestBodyLoading = false;
  String? requestBodyError;

  /// Drop any fetched or in-flight request body when the selection moves on.
  void resetRequestBody() {
    requestBodyBytes = null;
    requestBodyLoading = false;
    requestBodyError = null;
  }
}

class LiveCaptureSource extends ChangeNotifier {
  LiveCaptureSource(
    this.client, {
    this.exportDirectory,
    this.notificationWindow = const Duration(milliseconds: 33),
  });

  final CaptureClient client;

  /// Where HAR exports are written. Defaults to `$HOME/Downloads` (created if
  /// missing), falling back to `$HOME`; tests inject a temp directory.
  final String? exportDirectory;

  /// Coalescing window for event-driven row updates. The first event in a
  /// window notifies immediately (on a microtask) so a single event is still
  /// visible after one pump; later events in the window share one notification.
  final Duration notificationWindow;

  final List<String> _order = [];
  final Map<String, _LiveExchange> _exchanges = {};
  final Map<String, int> _index = {};
  final List<CapturedExchange> _rows = [];

  /// Live SSE events per exchange, oldest first, bounded per exchange. The
  /// Events tab merges these with the stored page so a never-closing stream
  /// keeps updating without an RPC per event.
  final Map<String, List<SseEvent>> _liveSse = {};
  static const int _maxLiveSseEvents = 10000;
  int _sseRevision = 0;

  /// Bumped on every live SSE event so the inspector can rebuild just the
  /// Events tab.
  int get sseRevision => _sseRevision;

  /// Stable read-only view of [_rows] so getters never copy the whole list.
  late final UnmodifiableListView<CapturedExchange> _rowsView =
      UnmodifiableListView(_rows);

  /// Bumped whenever a row is added, replaced or reset. Lets the screen cache
  /// a filtered projection without losing updates to rows mutated in place.
  int _revision = 0;
  int get revision => _revision;

  StreamSubscription<CaptureEvent>? _subscription;
  String? sessionId;
  String? activeSessionId;
  List<Session> sessions = const [];
  DaemonStatus? daemon;
  String? error;

  /// Failed attempts since the last successful attach (1 after the first
  /// failure). The onboarding panel uses it to show a loading state briefly
  /// instead of flashing the error while the daemon is coming up.
  int get reconnectAttempt => _reconnectAttempt;
  int droppedEvents = 0;
  bool connected = false;
  bool recording = false;

  /// True while the source is trying to (re)attach after a dropped daemon
  /// connection. The screen surfaces this instead of a bare "offline".
  bool reconnecting = false;
  int selected = -1;

  /// Non-null while the row list shows search results instead of live rows.
  String? searchQuery;
  String? searchError;
  bool _reloadingStored = false;

  /// Search paging state. `searchTotal` is the daemon's full match count;
  /// `_searchOffset` advances by the number of rows requested, not the number
  /// returned, so a page that races a write cannot repeat rows.
  int searchTotal = 0;
  int searchLoaded = 0;
  int _searchOffset = 0;
  bool searchLoadingMore = false;
  CaptureFilter _searchFilter = const CaptureFilter();

  /// Guards against an older, slower search response replacing a newer one.
  int _searchRequest = 0;

  /// Session history paging. Page 0 is the newest 500 rows; older pages are
  /// prepended above them.
  int sessionTotal = 0;
  int _sessionLoaded = 0;
  bool sessionLoadingOlder = false;
  String? sessionOlderError;

  /// Invalidates in-flight request-body fetches when the selection changes.
  int _requestBodyGeneration = 0;

  bool get searching => searchQuery != null;

  /// True when the daemon reported more session rows than are loaded.
  bool get hasOlderSession =>
      !searching && sessionId != null && _sessionLoaded < sessionTotal;

  /// Number of session-history rows currently loaded (page 0 and older pages).
  int get sessionLoaded => _sessionLoaded;

  /// True when more daemon search results exist beyond [searchLoaded].
  bool get hasMoreSearch => searching && _searchOffset < searchTotal;

  Session? get currentSession {
    for (final session in sessions) {
      if (session.id == sessionId) return session;
    }
    return null;
  }

  bool get canControl =>
      connected && sessionId != null && sessionId == activeSessionId;

  String get sessionLabel {
    final session = currentSession;
    if (session == null) return '';
    if (session.name.isNotEmpty) return session.name;
    return session.id.length > 12 ? session.id.substring(0, 12) : session.id;
  }

  String get stateLabel {
    final session = currentSession;
    if (session == null) return 'disconnected';
    if (session.endedAtUnixMs > 0) return 'closed';
    if (session.id == activeSessionId) {
      return recording ? 'recording' : 'paused';
    }
    return 'historical';
  }

  Future<void> refreshSessions() async {
    sessions = await client.listSessions(limit: 30);
    activeSessionId = null;
    for (final session in sessions) {
      if (session.endedAtUnixMs == 0) {
        activeSessionId = session.id;
        break;
      }
    }
    notifyListeners();
  }

  Future<void> selectSession(String id) => _loadSession(id, subscribe: true);

  /// True while [newSession] is stopping the old session or starting the new
  /// one. The UI disables Stop/New so a double tap cannot start two sessions.
  bool get sessionBusy => _sessionActionBusy;
  bool _sessionActionBusy = false;

  /// Default name for a fresh desktop session, e.g. `desktop 14:32`.
  static String defaultSessionName({DateTime? now}) {
    final time = now ?? DateTime.now();
    String two(int value) => value.toString().padLeft(2, '0');
    return 'desktop ${two(time.hour)}:${two(time.minute)}';
  }

  /// Stop the daemon's active session and close it in the store.
  ///
  /// The selected session and its rows stay visible (the header reads
  /// `closed`), but no new events are applied and the subscription is
  /// cancelled. Idempotent when nothing is recording; a failed RPC leaves the
  /// active session and subscription untouched so the daemon state and the UI
  /// cannot disagree.
  Future<void> stopSession() async {
    final id = activeSessionId;
    if (id == null) return;
    try {
      await client.stopSession(sessionId: id);
    } catch (exception) {
      error = '$exception';
      notifyListeners();
      return;
    }
    _detachStoppedSession(id);
    await _refreshSessionsAfterStop();
  }

  void _detachStoppedSession(String id) {
    if (sessionId == id) {
      final subscription = _subscription;
      _subscription = null;
      // Cancellation takes effect immediately; the returned future is only a
      // cleanup completion and must not delay the UI state below.
      if (subscription != null) unawaited(subscription.cancel());
    }
    recording = false;
    activeSessionId = null;
  }

  Future<void> _refreshSessionsAfterStop() async {
    try {
      await refreshSessions();
    } catch (exception) {
      // The stop succeeded; keep the local closed state even if the picker
      // refresh fails.
      error = '$exception';
    }
    notifyListeners();
  }

  /// Stop the active session (when there is one), start a fresh one and
  /// attach to it. Ignored while another new-session attempt is in flight or
  /// when the daemon is offline.
  Future<void> newSession({String? name}) async {
    if (_sessionActionBusy || !connected) return;
    _sessionActionBusy = true;
    try {
      final previous = activeSessionId;
      if (previous != null) {
        try {
          await client.stopSession(sessionId: previous);
        } catch (exception) {
          error = '$exception';
          notifyListeners();
          return;
        }
        _detachStoppedSession(previous);
        await _refreshSessionsAfterStop();
      }

      final started = await client.startSession(
        name: (name == null || name.trim().isEmpty)
            ? defaultSessionName()
            : name.trim(),
      );
      if (_disposed) return;
      recording = true;
      reconnecting = false;
      error = null;
      activeSessionId = started.id;
      try {
        await refreshSessions();
      } catch (exception) {
        error = '$exception';
      }
      if (_disposed) return;
      // Keep the returned session authoritative when the picker list lags the
      // start RPC.
      if (!sessions.any((session) => session.id == started.id)) {
        sessions = [started, ...sessions];
      }
      activeSessionId = started.id;
      await _loadSession(started.id, subscribe: true);
    } catch (exception) {
      if (_disposed) return;
      error = '$exception';
      if (activeSessionId == null) recording = false;
      notifyListeners();
    } finally {
      _sessionActionBusy = false;
      if (!_disposed) notifyListeners();
    }
  }

  /// Load older history pages until the [oneBased] row (oldest = 1) is
  /// present, then select it. No-op when searching, out of range or when the
  /// session changed while the pages were loading. Live rows keep appending
  /// for the active session while the older pages are prepended.
  Future<bool> jumpToSession(int oneBased) async {
    final id = sessionId;
    if (id == null ||
        searching ||
        oneBased < 1 ||
        oneBased > sessionTotal ||
        sessionTotal == 0) {
      return false;
    }
    final target = oneBased - 1;
    final request = ++_searchRequest;
    sessionLoadingOlder = true;
    sessionOlderError = null;
    notifyListeners();
    var jumped = false;
    try {
      while (_sessionLoaded < sessionTotal &&
          target < sessionTotal - _sessionLoaded) {
        final offset = _sessionLoaded;
        final page = await client.sessionExchanges(
          id,
          offset: offset,
          limit: 500,
        );
        if (request != _searchRequest || id != sessionId || searching) {
          return false;
        }
        final added = _prependStored(page.exchanges);
        sessionTotal = page.total;
        if (added == 0) break;
        _sessionLoaded += added;
      }
      // The loaded window covers [sessionTotal - sessionLoaded, sessionTotal).
      final firstLoaded = sessionTotal - _sessionLoaded;
      if (target < firstLoaded) return false;
      final rowIndex = target - firstLoaded;
      await select(rowIndex);
      jumped = selected == rowIndex;
    } catch (exception) {
      if (request != _searchRequest) return false;
      sessionOlderError = '$exception';
    } finally {
      if (request == _searchRequest) {
        sessionLoadingOlder = false;
        notifyListeners();
      }
    }
    return jumped;
  }

  Future<void> _loadSession(String id, {required bool subscribe}) async {
    await _subscription?.cancel();
    _subscription = null;

    sessionId = id;
    selected = -1;
    _searchRequest++;
    searchQuery = null;
    searchError = null;
    searchTotal = 0;
    searchLoaded = 0;
    _searchOffset = 0;
    searchLoadingMore = false;
    _searchFilter = const CaptureFilter();
    sessionLoadingOlder = false;
    sessionOlderError = null;
    sessionTotal = 0;
    _sessionLoaded = 0;
    _resetRows();

    // Subscribe before the page fetch. A request captured between the page
    // query and the stream subscription would otherwise be stored but missing
    // from the live view until the user reloaded. Page rows are prepended so
    // any events already delivered stay at the newer end of the list.
    if (subscribe && id == activeSessionId) {
      _subscription = client
          .events(sessionId: id)
          .listen(
            _onEvent,
            onError: (Object exception) {
              error = '$exception';
              connected = false;
              reconnecting = true;
              _subscription = null;
              notifyListeners();
              _scheduleReconnect();
            },
            onDone: () {
              if (_disposed) return;
              connected = false;
              reconnecting = true;
              _subscription = null;
              notifyListeners();
              _scheduleReconnect();
            },
          );
    }

    try {
      final page = await client.sessionExchanges(id, offset: 0, limit: 500);
      _prependStored(page.exchanges);
      sessionTotal = page.total;
      _sessionLoaded = page.exchanges.length;
    } catch (_) {
      await _subscription?.cancel();
      _subscription = null;
      rethrow;
    }
    notifyListeners();
  }

  _LiveExchange _fromStored(StoredExchange stored) {
    final exchange =
        _LiveExchange(
            id: stored.id,
            method: stored.method,
            url: stored.url,
            time: _formatTime(stored.startedAtUnixMs.toInt()),
            tls: stored.tls,
          )
          ..status = stored.status
          ..protocol = stored.httpVersion.isEmpty
              ? 'http/1.1'
              : stored.httpVersion
          ..parentExchangeId = stored.parentExchangeId
          ..requestTrailers = _toMap(stored.requestTrailers)
          ..trailers = _toMap(stored.trailers)
          ..durationMs = stored.durationMs.toInt()
          ..responseBytes = stored.responseBodyBytes.toInt()
          ..requestHeaders = _toMap(stored.requestHeaders)
          ..responseHeaders = _toMap(stored.responseHeaders);
    if (stored.hasResponseBody() && stored.responseBody.blobId.isNotEmpty) {
      exchange.responseBlobId = stored.responseBody.blobId;
    }
    if (stored.hasRequestBody() && stored.requestBody.blobId.isNotEmpty) {
      exchange.requestBlobId = stored.requestBody.blobId;
    }
    return exchange;
  }

  void _applyStored(StoredExchange stored) {
    final exchange = _fromStored(stored);
    _index[exchange.id] = _rows.length;
    _exchanges[exchange.id] = exchange;
    _order.add(exchange.id);
    _rows.add(_rowFor(exchange));
    _revision++;
  }

  /// Insert [stored] (oldest first) at the top of the list, never duplicating
  /// a row that is already loaded. The selected row keeps its identity.
  int _prependStored(List<StoredExchange> stored) {
    // Build the prefix once: inserting each row at index 0 is quadratic for
    // large pages (and the 50k-row fixture loads in one call).
    final newIds = <String>[];
    final newRows = <CapturedExchange>[];
    for (final item in stored) {
      if (_exchanges.containsKey(item.id)) continue;
      final exchange = _fromStored(item);
      _exchanges[exchange.id] = exchange;
      newIds.add(exchange.id);
      newRows.add(_rowFor(exchange));
    }
    final added = newIds.length;
    if (added == 0) return 0;
    _order.insertAll(0, newIds);
    _rows.insertAll(0, newRows);
    if (selected >= 0) selected += added;
    _reindex();
    _revision++;
    return added;
  }

  void _reindex() {
    _index.clear();
    for (var index = 0; index < _order.length; index++) {
      _index[_order[index]] = index;
    }
  }

  /// Load the next older page of session history above the current rows.
  Future<void> loadOlderSession() async {
    final id = sessionId;
    if (id == null ||
        searching ||
        sessionLoadingOlder ||
        _sessionLoaded >= sessionTotal) {
      return;
    }
    final offset = _sessionLoaded;
    final request = ++_searchRequest;
    sessionLoadingOlder = true;
    sessionOlderError = null;
    notifyListeners();
    try {
      final page = await client.sessionExchanges(
        id,
        offset: offset,
        limit: 500,
      );
      if (request != _searchRequest || id != sessionId || searching) return;
      final added = _prependStored(page.exchanges);
      _sessionLoaded += added;
      sessionTotal = page.total;
    } catch (exception) {
      if (request != _searchRequest) return;
      sessionOlderError = '$exception';
    } finally {
      if (request == _searchRequest) sessionLoadingOlder = false;
      notifyListeners();
    }
  }

  static Future<LiveCaptureSource> connect({String? host, int? port}) async {
    final environment = Platform.environment;
    host ??= environment['HTK_DAEMON_HOST'] ?? HtkClient.defaultHost;
    port ??=
        int.tryParse(environment['HTK_DAEMON_PORT'] ?? '') ??
        HtkClient.defaultPort;
    final client = await HtkClient.connect(host: host, port: port);
    final source = LiveCaptureSource(client);
    await source.start();
    return source;
  }

  /// Attach to the daemon. A failed first attempt leaves the source in the
  /// reconnecting state and schedules the next exponential-backoff retry, so
  /// the UI never needs a second manual gesture.
  Future<void> start() async {
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _reconnectAttempt = 0;
    await _subscription?.cancel();
    _subscription = null;
    error = null;
    reconnecting = true;
    notifyListeners();
    await _attemptConnect();
  }

  Timer? _reconnectTimer;
  int _reconnectAttempt = 0;
  bool _connectingNow = false;

  /// 1 s, 2 s, 4 s … capped at 30 s.
  static Duration _reconnectDelay(int attempt) {
    final seconds = 1 << attempt.clamp(0, 5);
    return Duration(seconds: seconds > 30 ? 30 : seconds);
  }

  Future<void> _attemptConnect() async {
    if (_disposed || _connectingNow) return;
    _connectingNow = true;
    try {
      daemon = await client.status();
      final session = await client.startSession(name: 'desktop');
      if (_disposed) return;
      connected = true;
      recording = true;
      reconnecting = false;
      error = null;
      _reconnectAttempt = 0;
      await refreshSessions();
      if (_disposed) return;
      await _loadSession(session.id, subscribe: true);
    } catch (exception) {
      if (_disposed) return;
      error = '$exception';
      connected = false;
      reconnecting = true;
      notifyListeners();
      _scheduleReconnect();
    } finally {
      _connectingNow = false;
    }
  }

  void _scheduleReconnect() {
    if (_disposed || _reconnectTimer != null) return;
    final delay = _reconnectDelay(_reconnectAttempt);
    if (_reconnectAttempt < 5) _reconnectAttempt++;
    _reconnectTimer = Timer(delay, () {
      _reconnectTimer = null;
      unawaited(_attemptConnect());
    });
  }

  /// Show daemon-side search results for [rawQuery] instead of live rows.
  /// Paused/cleared through [clearSearch]; live events are ignored meanwhile.
  ///
  /// Search covers the whole store (all sessions), independent of the session
  /// currently shown. [filter]'s active method/status/host dimensions are
  /// forwarded to the daemon so paging covers the whole store rather than the
  /// rows on screen.
  Future<void> search(
    String rawQuery, {
    CaptureFilter? filter,
    int limit = 100,
  }) async {
    final query = rawQuery.trim();
    final id = sessionId;
    if (query.isEmpty) {
      await clearSearch();
      return;
    }
    if (!connected) return;

    final activeFilter = filter ?? const CaptureFilter();
    final request = ++_searchRequest;
    try {
      final page = await client.searchExchanges(
        query,
        method: _methodTerm(activeFilter),
        statusClass: _statusClass(activeFilter),
        hostContains: activeFilter.hostTerm,
        offset: 0,
        limit: limit,
      );
      // A newer query (or session switch/clear) won the race.
      if (request != _searchRequest || id != sessionId) return;
      _resetRows();
      // The daemon returns newest first; the list shows oldest first.
      for (final exchange in page.exchanges.reversed) {
        _applyStored(exchange);
      }
      searchQuery = query;
      searchError = null;
      searchTotal = page.total;
      searchLoaded = page.exchanges.length;
      _searchOffset = limit;
      _searchFilter = activeFilter;
      searchLoadingMore = false;
      sessionLoadingOlder = false;
      selected = -1;
      notifyListeners();
    } catch (exception) {
      if (request != _searchRequest) return;
      searchError = '$exception';
      notifyListeners();
    }
  }

  /// Append the next page of daemon search results above the current rows.
  Future<void> loadMoreSearch() async {
    final query = searchQuery;
    final id = sessionId;
    if (query == null ||
        id == null ||
        searchLoadingMore ||
        _searchOffset >= searchTotal) {
      return;
    }
    final request = _searchRequest;
    final offset = _searchOffset;
    searchLoadingMore = true;
    searchError = null;
    notifyListeners();
    try {
      final page = await client.searchExchanges(
        query,
        method: _methodTerm(_searchFilter),
        statusClass: _statusClass(_searchFilter),
        hostContains: _searchFilter.hostTerm,
        offset: offset,
        limit: 100,
      );
      if (request != _searchRequest ||
          id != sessionId ||
          searchQuery != query) {
        return;
      }
      final ordered = page.exchanges.reversed.toList();
      final added = _prependStored(ordered);
      searchLoaded += added;
      searchTotal = page.total;
      _searchOffset = offset + 100;
    } catch (exception) {
      if (request != _searchRequest) return;
      searchError = '$exception';
    } finally {
      if (request == _searchRequest) searchLoadingMore = false;
      notifyListeners();
    }
  }

  static String _methodTerm(CaptureFilter filter) {
    final method = filter.method;
    if (method == CaptureMethodFilter.any ||
        method == CaptureMethodFilter.other) {
      return '';
    }
    return method.label;
  }

  static int _statusClass(CaptureFilter filter) {
    return switch (filter.status) {
      CaptureStatusFilter.any => 0,
      CaptureStatusFilter.success => 2,
      CaptureStatusFilter.redirect => 3,
      CaptureStatusFilter.clientError => 4,
      CaptureStatusFilter.serverError => 5,
    };
  }

  /// Leave search mode and rebuild the row list from the active session.
  /// The live subscription is kept: only the rows are replaced.
  Future<void> clearSearch() async {
    if (searchQuery == null && searchError == null) return;
    final id = sessionId;
    _searchRequest++;
    searchQuery = null;
    searchError = null;
    searchTotal = 0;
    searchLoaded = 0;
    _searchOffset = 0;
    searchLoadingMore = false;
    _searchFilter = const CaptureFilter();
    selected = -1;
    if (id == null) {
      _resetRows();
      notifyListeners();
      return;
    }

    _reloadingStored = true;
    try {
      final page = await client.sessionExchanges(id, offset: 0, limit: 500);
      if (id != sessionId) return;
      _resetRows();
      for (final exchange in page.exchanges) {
        _applyStored(exchange);
      }
      sessionTotal = page.total;
      _sessionLoaded = page.exchanges.length;
    } catch (exception) {
      searchError = '$exception';
    } finally {
      _reloadingStored = false;
    }
    notifyListeners();
  }

  void _resetRows() {
    _requestBodyGeneration++;
    _order.clear();
    _exchanges.clear();
    _index.clear();
    _rows.clear();
    _liveSse.clear();
    _sseRevision++;
    _revision++;
  }

  /// WebSocket frames recorded for an exchange (captured up to ~100 ms ago)
  /// plus whether the tunnel is still live for the frame composer.
  Future<WsFramePage> frames(String exchangeId) =>
      client.wsFramePage(exchangeId);

  /// Inject one complete frame (or one fragmented message when [fragments] is
  /// non-empty) into a live tunnel. Returns the first captured frame, or null
  /// when it had to wait behind an in-flight fragmented message. A fragmented
  /// send returns the message-start frame; the continuation rows arrive with
  /// the next liveness refresh.
  Future<WebSocketFrame?> sendFrame(
    String exchangeId, {
    required bool clientToServer,
    required int opcode,
    required Uint8List payload,
    bool fin = true,
    bool masked = false,
    List<WsFrameSpec>? fragments,
  }) async {
    if (fragments != null && fragments.isNotEmpty) {
      final frames = await client.sendWsFrames(
        exchangeId,
        clientToServer: clientToServer,
        frames: fragments,
      );
      return frames.isEmpty ? null : frames.first;
    }
    return client.sendWsFrame(
      exchangeId,
      clientToServer: clientToServer,
      opcode: opcode,
      payload: payload,
      fin: fin,
      masked: masked,
    );
  }

  /// Stored Server-Sent Events for an exchange, oldest first.
  Future<SseEventPage> sseEvents(
    String exchangeId, {
    int offset = 0,
    int limit = 10000,
  }) => client.sseEvents(exchangeId, offset: offset, limit: limit);

  /// Live SSE events seen since the session attached, oldest first. Bounded per
  /// exchange; the Events tab dedupes these against the stored page by
  /// sequence.
  List<SseEvent> liveSseEvents(String exchangeId) =>
      List.unmodifiable(_liveSse[exchangeId] ?? const <SseEvent>[]);

  /// Frames of one exchange filtered by full-payload search. The daemon
  /// searches complete text messages, or binary messages when the query is
  /// even-length hex; `total`/`matched` drive "N of total".
  Future<WsFramePage> searchFrames(String exchangeId, String query) =>
      client.searchWsFrames(exchangeId, query);

  /// Replay a stored exchange; edits are sent as a body override.
  Future<ReplayResult> replay(
    String exchangeId, {
    List<(String, String)> headers = const [],
    List<String> removeHeaders = const [],
    Uint8List? body,
  }) async {
    final result = await client.replayExchange(
      exchangeId,
      headers: headers,
      removeHeaders: removeHeaders,
      body: body,
    );
    return result;
  }

  /// User-initiated retry from the error panel.
  Future<void> reconnect() => start();

  /// Stop recording but keep the session and the subscription.
  Future<void> pause() async {
    if (!connected || !recording) return;
    try {
      await client.pauseSession();
      recording = false;
      await refreshSessions();
      notifyListeners();
    } catch (exception) {
      error = '$exception';
      notifyListeners();
    }
  }

  /// Continue the paused session.
  Future<void> resume() async {
    if (!connected || recording) return;
    try {
      await client.resumeSession();
      recording = true;
      await refreshSessions();
      notifyListeners();
    } catch (exception) {
      error = '$exception';
      notifyListeners();
    }
  }

  /// Rename a session (the active one included) and refresh the picker.
  Future<void> renameSession(String id, String name) async {
    final trimmed = name.trim();
    if (trimmed.isEmpty) {
      throw ArgumentError.value(name, 'name', 'Session name must not be empty');
    }
    await client.renameSession(id, trimmed);
    await refreshSessions();
  }

  /// Delete a historical session and drop it from the picker. When the deleted
  /// session was selected, return to the active session (or an empty view when
  /// no session is recording).
  Future<void> deleteSession(String id) async {
    if (id == activeSessionId) {
      throw StateError('The active session cannot be deleted');
    }
    await client.deleteSession(id);
    final wasSelected = sessionId == id;
    await refreshSessions();
    if (!wasSelected) {
      notifyListeners();
      return;
    }

    final fallback = activeSessionId;
    if (fallback != null && fallback != id) {
      await selectSession(fallback);
      return;
    }
    await _subscription?.cancel();
    _subscription = null;
    sessionId = null;
    selected = -1;
    _searchRequest++;
    searchQuery = null;
    searchError = null;
    _resetRows();
    notifyListeners();
  }

  /// Export a session as HAR: ask the daemon for the blob, fetch it, and write
  /// `htk-<safe-session-name>.har` into the export directory. Returns the
  /// absolute path.
  Future<String> exportHar(String id, {String name = ''}) async {
    final response = await client.exportSession(id);
    final bytes = await client.blob(response.blobId);
    final label = name.trim().isEmpty ? id : name;
    final path = _exportPath(label);
    final file = File(path);
    await file.parent.create(recursive: true);
    await file.writeAsBytes(bytes, flush: true);
    return path;
  }

  String _exportPath(String label) {
    final directory = exportDirectory ?? _defaultExportDirectory();
    return '$directory${Platform.pathSeparator}'
        'htk-${safeHarName(label)}.har';
  }

  static String _defaultExportDirectory() {
    final home = userHomeDirectory;
    if (home == null || home.isEmpty) return Directory.current.path;
    final separator = Platform.pathSeparator;
    final downloads = '$home${separator}Downloads';
    try {
      Directory(downloads).createSync(recursive: true);
      return downloads;
    } catch (_) {
      return home;
    }
  }

  /// Filesystem-safe stem for a HAR export file name.
  static String safeHarName(String label) {
    var safe = label
        .trim()
        .toLowerCase()
        .replaceAll(RegExp(r'[^a-z0-9._-]+'), '-')
        .replaceAll(RegExp('-{2,}'), '-')
        .replaceAll(RegExp(r'^[-.]+'), '')
        .replaceAll(RegExp(r'[-.]+$'), '');
    if (safe.length > 80) safe = safe.substring(0, 80);
    return safe.isEmpty ? 'session' : safe;
  }

  List<CapturedExchange> get rows => _rowsView;

  String? get selectedId =>
      selected >= 0 && selected < _order.length ? _order[selected] : null;

  CapturedExchange? get selectedExchange =>
      selected >= 0 && selected < _rows.length ? _rows[selected] : null;

  _LiveExchange? get _selectedLive => selected >= 0 && selected < _order.length
      ? _exchanges[_order[selected]]
      : null;

  bool get selectedHasBlob => _selectedLive?.responseBlobId != null;
  String? get selectedBody => _selectedLive?.body;

  /// Raw response bytes behind [selectedBody], for the body inspector.
  Uint8List? get selectedBodyBytes => _selectedLive?.bodyBytes;
  bool get selectedBodyLoading => _selectedLive?.bodyLoading ?? false;
  String? get selectedBodyError => _selectedLive?.bodyError;

  bool get selectedHasRequestBody => _selectedLive?.requestBlobId != null;
  String? get selectedRequestBodyBlobId => _selectedLive?.requestBlobId;
  Uint8List? get selectedRequestBodyBytes => _selectedLive?.requestBodyBytes;
  bool get selectedRequestBodyLoading =>
      _selectedLive?.requestBodyLoading ?? false;
  String? get selectedRequestBodyError => _selectedLive?.requestBodyError;

  Future<void> select(int index) async {
    final previous = _selectedLive;
    selected = index;
    final exchange = _selectedLive;
    if (previous != exchange) {
      // A body fetched for the old row must not land on the new one.
      _requestBodyGeneration++;
      previous?.resetRequestBody();
    }
    notifyListeners();
    if (exchange == null) return;
    await _loadResponseBody(exchange);
  }

  /// Fetch the selected response body if it is not in hand. Waits for an
  /// in-flight fetch instead of starting a second one.
  Future<void> loadSelectedResponseBody() async {
    final exchange = _selectedLive;
    if (exchange == null) return;
    await _loadResponseBody(exchange);
  }

  /// Nearest earlier row with the same method/host/path, or the immediately
  /// previous row when no matching endpoint is loaded.
  CapturedExchange? previousComparableTo(CapturedExchange current) {
    final index = current.id.isEmpty
        ? _rows.indexOf(current)
        : _rows.indexWhere((row) => row.id == current.id);
    if (index <= 0) return null;
    for (var i = index - 1; i >= 0; i--) {
      final row = _rows[i];
      if (row.method == current.method &&
          row.host == current.host &&
          row.path == current.path) {
        return row;
      }
    }
    return _rows[index - 1];
  }

  /// Response bytes for any loaded row, fetching its blob on demand.
  Future<Uint8List?> responseBytesFor(CapturedExchange row) async {
    final exchange = _exchanges[row.id];
    if (exchange == null) return null;
    if (exchange.bodyBytes != null) return exchange.bodyBytes;
    final blobId = exchange.responseBlobId;
    if (blobId == null || blobId.isEmpty) return null;
    try {
      final bytes = await client.blob(blobId);
      exchange.bodyBytes = bytes;
      return bytes;
    } catch (_) {
      return null;
    }
  }

  Future<void> _loadResponseBody(_LiveExchange exchange) async {
    if (exchange.responseBlobId == null || exchange.body != null) return;
    if (exchange.bodyLoading) {
      while (exchange.bodyLoading && !_disposed) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      return;
    }

    exchange.bodyLoading = true;
    notifyListeners();
    try {
      final bytes = await client.blob(exchange.responseBlobId!);
      exchange.bodyBytes = bytes;
      exchange.body = _renderBody(bytes);
    } catch (exception) {
      exchange.bodyError = '$exception';
    } finally {
      exchange.bodyLoading = false;
      _refreshRow(exchange);
      notifyListeners();
    }
  }

  /// Fetch the selected exchange's request body on demand. Does nothing when
  /// the row has no captured body, the bytes are already loaded, or a fetch is
  /// already in flight. Results from a fetch that started before a selection
  /// change are dropped.
  Future<void> loadRequestBody() async {
    final exchange = _selectedLive;
    if (exchange == null) return;
    final blobId = exchange.requestBlobId;
    if (blobId == null) return;
    if (exchange.requestBodyBytes != null || exchange.requestBodyLoading) {
      return;
    }

    final generation = _requestBodyGeneration;
    exchange.requestBodyLoading = true;
    exchange.requestBodyError = null;
    notifyListeners();
    try {
      final bytes = await client.blob(blobId);
      if (generation != _requestBodyGeneration) return;
      exchange.requestBodyBytes = bytes;
    } catch (exception) {
      if (generation != _requestBodyGeneration) return;
      exchange.requestBodyError = '$exception';
    } finally {
      exchange.requestBodyLoading = false;
      notifyListeners();
    }
  }

  void _onEvent(CaptureEvent event) {
    // Search results are a snapshot; do not mix live rows into them, and
    // ignore events while the row list is being replaced from the store.
    if (_reloadingStored || searching) return;

    switch (event.whichEvent()) {
      case CaptureEvent_Event.started:
        final started = event.started;
        final existing = _exchanges[started.exchangeId];
        if (existing != null) {
          // A reattach or a stored page may already contain this row; update
          // it in place instead of adding a duplicate.
          existing.protocol = started.httpVersion.isEmpty
              ? 'http/1.1'
              : started.httpVersion;
          existing.parentExchangeId = started.parentExchangeId;
          _refreshRow(existing);
          _notifySoon();
          return;
        }
        final exchange =
            _LiveExchange(
                id: started.exchangeId,
                method: started.method,
                url: started.url,
                time: _formatTime(started.startedAtUnixMs.toInt()),
                tls: started.tls,
              )
              ..protocol = started.httpVersion.isEmpty
                  ? 'http/1.1'
                  : started.httpVersion
              ..parentExchangeId = started.parentExchangeId;
        _index[exchange.id] = _rows.length;
        _exchanges[exchange.id] = exchange;
        _order.add(exchange.id);
        _rows.add(_rowFor(exchange));
        _revision++;
        _notifySoon();
      case CaptureEvent_Event.headers:
        final headers = event.headers;
        final exchange = _exchanges[headers.exchangeId];
        if (exchange == null) return;
        exchange.requestHeaders = _toMap(headers.requestHeaders);
        exchange.responseHeaders = _toMap(headers.responseHeaders);
        exchange.status = headers.statusCode;
        _refreshRow(exchange);
        _notifySoon();
      case CaptureEvent_Event.completed:
        final completed = event.completed;
        final exchange = _exchanges[completed.exchangeId];
        if (exchange == null) return;
        exchange.status = completed.statusCode;
        exchange.requestTrailers = _toMap(completed.requestTrailers);
        exchange.trailers = _toMap(completed.trailers);
        if (completed.hasTiming()) {
          final timing = completed.timing;
          exchange.dnsMs = timing.dnsMs;
          exchange.connectMs = timing.connectMs;
          exchange.tlsMs = timing.tlsMs;
          exchange.ttfbMs = timing.ttfbMs;
          exchange.downloadMs = timing.downloadMs;
          final total =
              timing.dnsMs +
              timing.connectMs +
              timing.tlsMs +
              timing.ttfbMs +
              timing.downloadMs;
          exchange.durationMs = total > 0 ? total : exchange.durationMs;
        }
        exchange.responseBytes = completed.responseBodyBytes.toInt();
        final blobId = completed.hasResponseBody()
            ? completed.responseBody.blobId
            : null;
        exchange.responseBlobId = (blobId == null || blobId.isEmpty)
            ? null
            : blobId;
        final requestBlobId = completed.hasRequestBody()
            ? completed.requestBody.blobId
            : null;
        exchange.requestBlobId =
            (requestBlobId == null || requestBlobId.isEmpty)
            ? null
            : requestBlobId;
        _refreshRow(exchange);
        if (selected >= 0 &&
            selected < _order.length &&
            _order[selected] == exchange.id) {
          unawaited(select(selected));
        }
        _notifySoon();
      case CaptureEvent_Event.stats:
        droppedEvents += event.stats.droppedEvents;
        _notifySoon();
      case CaptureEvent_Event.sse:
        final sse = event.sse;
        if (sse.exchangeId.isEmpty) return;
        final list = _liveSse.putIfAbsent(sse.exchangeId, () => <SseEvent>[]);
        if (list.length >= _maxLiveSseEvents) list.removeAt(0);
        list.add(sse);
        _sseRevision++;
        if (selectedId == sse.exchangeId) _notifySoon();
      default:
        break;
    }
  }

  void _refreshRow(_LiveExchange exchange) {
    final index = _index[exchange.id];
    if (index == null) return;
    _rows[index] = _rowFor(exchange);
    _revision++;
  }

  CapturedExchange _rowFor(_LiveExchange exchange) {
    final uri = Uri.tryParse(exchange.url);
    final path = uri == null
        ? exchange.url
        : (uri.hasQuery ? '${uri.path}?${uri.query}' : uri.path);
    return CapturedExchange(
      id: exchange.id,
      time: exchange.time,
      method: exchange.method,
      status: exchange.status,
      host: uri?.host ?? '',
      path: path,
      scheme: uri?.scheme ?? '',
      protocol: exchange.protocol,
      requestTrailers: exchange.requestTrailers,
      trailers: exchange.trailers,
      size: exchange.responseBytes > 0 ? _bytes(exchange.responseBytes) : '—',
      durationMs: exchange.durationMs,
      dnsMs: exchange.dnsMs,
      connectMs: exchange.connectMs,
      tlsMs: exchange.tlsMs,
      ttfbMs: exchange.ttfbMs,
      downloadMs: exchange.downloadMs,
      requestHeaders: exchange.requestHeaders,
      responseHeaders: exchange.responseHeaders,
      responseBody: exchange.body ?? '',
      parentExchangeId: exchange.parentExchangeId,
    );
  }

  static Map<String, String> _toMap(List<Header> headers) {
    final map = <String, String>{};
    for (final header in headers) {
      map[header.name] = header.value;
    }
    return map;
  }

  static String _formatTime(int unixMs) {
    final date = DateTime.fromMillisecondsSinceEpoch(unixMs).toLocal();
    String two(int value) => value.toString().padLeft(2, '0');
    return '${two(date.hour)}:${two(date.minute)}:${two(date.second)}.'
        '${date.millisecond.toString().padLeft(3, '0')}';
  }

  static String _bytes(int count) {
    if (count < 1024) return '$count B';
    if (count < 1024 * 1024) return '${(count / 1024).toStringAsFixed(1)} kB';
    return '${(count / (1024 * 1024)).toStringAsFixed(1)} MB';
  }

  static String _renderBody(Uint8List bytes) {
    final text = const Utf8Decoder(allowMalformed: true).convert(bytes);
    if (text.contains('\uFFFD')) {
      return '<binary ${bytes.length} bytes>';
    }
    try {
      final decoded = jsonDecode(text);
      return const JsonEncoder.withIndent('  ').convert(decoded);
    } catch (_) {
      return text;
    }
  }

  bool _pendingNotification = false;
  bool _notificationScheduled = false;
  Timer? _notificationTimer;

  /// Queue a row-update notification.
  ///
  /// The first call in a window flushes on a microtask (so one test event is
  /// visible after a single pump). Further calls inside [notificationWindow]
  /// only set a flag; the timer flushes them together. This keeps a burst of
  /// events to at most one rebuild per window without delaying the first row.
  void _notifySoon() {
    if (_disposed) return;
    _pendingNotification = true;
    if (_notificationScheduled) return;
    _notificationScheduled = true;
    scheduleMicrotask(_flushFirst);
  }

  void _flushFirst() {
    if (_disposed) return;
    _flushNotification();
    _startWindow();
  }

  void _startWindow() {
    _notificationTimer?.cancel();
    _notificationTimer = Timer(notificationWindow, _endWindow);
  }

  void _endWindow() {
    _notificationTimer = null;
    _notificationScheduled = false;
    if (_disposed) return;
    if (_pendingNotification) _notifySoon();
  }

  void _flushNotification() {
    if (!_pendingNotification) return;
    _pendingNotification = false;
    notifyListeners();
  }

  /// Flush a coalesced row update immediately. Tests use this when they do
  /// not want to wait for the window; the screen never calls it.
  void flushPendingNotifications() {
    if (_disposed) return;
    _notificationTimer?.cancel();
    _notificationTimer = null;
    _notificationScheduled = false;
    _flushNotification();
  }

  bool _disposed = false;

  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _notificationTimer?.cancel();
    _notificationTimer = null;
    _pendingNotification = false;
    _subscription?.cancel();
    unawaited(client.close());
    super.dispose();
  }
}
