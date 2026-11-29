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
import '../proto/htk.pb.dart';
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
  Map<String, String> requestTrailers = const {};
  Map<String, String> trailers = const {};
  int status = 0;
  int durationMs = 0;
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
  int droppedEvents = 0;
  bool connected = false;
  bool recording = false;
  int selected = -1;

  /// Non-null while the row list shows search results instead of live rows.
  String? searchQuery;
  String? searchError;
  bool _reloadingStored = false;

  /// Guards against an older, slower search response replacing a newer one.
  int _searchRequest = 0;

  /// Invalidates in-flight request-body fetches when the selection changes.
  int _requestBodyGeneration = 0;

  bool get searching => searchQuery != null;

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

  Future<void> _loadSession(String id, {required bool subscribe}) async {
    await _subscription?.cancel();
    _subscription = null;

    sessionId = id;
    selected = -1;
    _searchRequest++;
    searchQuery = null;
    searchError = null;
    _resetRows();

    final stored = await client.sessionExchanges(id);
    for (final exchange in stored) {
      _applyStored(exchange);
    }

    if (subscribe && id == activeSessionId) {
      _subscription = client
          .events(sessionId: id)
          .listen(
            _onEvent,
            onError: (Object exception) {
              error = '$exception';
              connected = false;
              notifyListeners();
            },
            onDone: () {
              connected = false;
              notifyListeners();
            },
          );
    }
    notifyListeners();
  }

  void _applyStored(StoredExchange stored) {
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
    _index[exchange.id] = _rows.length;
    _exchanges[exchange.id] = exchange;
    _order.add(exchange.id);
    _rows.add(_rowFor(exchange));
    _revision++;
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

  /// Attach to the daemon, retrying briefly so starting the app before the
  /// daemon is ready does not leave a dead view.
  Future<void> start() async {
    await _subscription?.cancel();
    _subscription = null;
    error = null;

    for (var attempt = 0; attempt < 5; attempt++) {
      try {
        daemon = await client.status();
        final session = await client.startSession(name: 'desktop');
        connected = true;
        recording = true;
        await refreshSessions();
        await _loadSession(session.id, subscribe: true);
        return;
      } catch (exception) {
        error = '$exception';
        connected = false;
        notifyListeners();
        if (attempt < 4) {
          await Future<void>.delayed(const Duration(milliseconds: 800));
        }
      }
    }
  }

  /// Show daemon-side search results for [rawQuery] instead of live rows.
  /// Paused/cleared through [clearSearch]; live events are ignored meanwhile.
  Future<void> search(String rawQuery) async {
    final query = rawQuery.trim();
    final id = sessionId;
    if (query.isEmpty) {
      await clearSearch();
      return;
    }
    if (id == null || !connected) return;

    final request = ++_searchRequest;
    try {
      final results = await client.searchExchanges(
        query,
        sessionId: id,
        limit: 500,
      );
      // A newer query (or session switch/clear) won the race.
      if (request != _searchRequest || id != sessionId) return;
      _resetRows();
      // The daemon returns newest first; the list shows oldest first.
      for (final exchange in results.reversed) {
        _applyStored(exchange);
      }
      searchQuery = query;
      searchError = null;
      selected = -1;
      notifyListeners();
    } catch (exception) {
      if (request != _searchRequest) return;
      searchError = '$exception';
      notifyListeners();
    }
  }

  /// Leave search mode and rebuild the row list from the active session.
  /// The live subscription is kept: only the rows are replaced.
  Future<void> clearSearch() async {
    if (searchQuery == null && searchError == null) return;
    final id = sessionId;
    _searchRequest++;
    searchQuery = null;
    searchError = null;
    selected = -1;
    if (id == null) {
      _resetRows();
      notifyListeners();
      return;
    }

    _reloadingStored = true;
    try {
      final stored = await client.sessionExchanges(id);
      if (id != sessionId) return;
      _resetRows();
      for (final exchange in stored) {
        _applyStored(exchange);
      }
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
    _revision++;
  }

  /// WebSocket frames recorded for an exchange (captured up to ~500 ms ago).
  Future<List<WebSocketFrame>> frames(String exchangeId) =>
      client.wsFrames(exchangeId);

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
    final home = Platform.environment['HOME'];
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
    if (exchange.responseBlobId == null || exchange.body != null) return;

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
                  : started.httpVersion;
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
        exchange.durationMs = completed.hasTiming()
            ? completed.timing.ttfbMs
            : exchange.durationMs;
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
      requestHeaders: exchange.requestHeaders,
      responseHeaders: exchange.responseHeaders,
      responseBody: exchange.body ?? '',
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
    _notificationTimer?.cancel();
    _notificationTimer = null;
    _pendingNotification = false;
    _subscription?.cancel();
    unawaited(client.close());
    super.dispose();
  }
}
