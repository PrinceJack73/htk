import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';

import '../capture/proxy_tunnel.dart';
import '../connection/backoff.dart';
import '../connection/companion_client.dart';
import '../connection/errors.dart';
import '../connection/proto_mapping.dart';
import '../model/models.dart';
import '../pairing/pairing_gateway.dart';
import '../pairing/pairing_link.dart';
import '../proto/htk.pb.dart' as proto;
import '../storage/companion_store.dart';
import '../util/body_render.dart';
import '../util/har_share.dart';

enum CompanionStatus {
  starting,
  unpaired,
  pairing,
  connecting,
  connected,
  reconnecting,
  offline,

  /// The desktop revoked this device (or the pin no longer matches). Stored
  /// credentials have been cleared; the pair screen explains why.
  revoked,
}

/// Owns pairing, the capture channel and all screen state.
class CompanionController extends ChangeNotifier {
  CompanionController({
    required CompanionStore store,
    CompanionClientFactory? clientFactory,
    PairingGatewayFactory? pairingFactory,
    BackoffPolicy? backoff,
    String Function()? deviceName,
    String Function()? deviceKey,
    HarFileWriter? harWriter,
    HarFileSharer? harSharer,
  }) : _store = store,
       _clientFactory = clientFactory ?? defaultCompanionClientFactory,
       _pairingFactory = pairingFactory ?? defaultPairingGatewayFactory,
       _backoff = backoff ?? BackoffPolicy(),
       _deviceName = deviceName ?? defaultDeviceName,
       _deviceKey = deviceKey ?? generateDeviceKey,
       _harWriter = harWriter ?? writeHarToTemp,
       _harSharer = harSharer ?? shareHarFile;

  final CompanionStore _store;
  final CompanionClientFactory _clientFactory;
  final PairingGatewayFactory _pairingFactory;
  final BackoffPolicy _backoff;
  final String Function() _deviceName;
  final String Function() _deviceKey;
  final HarFileWriter _harWriter;
  final HarFileSharer _harSharer;

  CompanionStatus _status = CompanionStatus.starting;
  StoredCompanion? _companion;
  CompanionClient? _client;
  String? _lastError;
  String? _pairError;
  Timer? _reconnectTimer;
  StreamSubscription<proto.CaptureEvent>? _stream;
  int _streamGeneration = 0;
  bool _reconnecting = false;
  bool _disposed = false;

  List<SessionInfo> _sessions = const [];
  bool _sessionsLoading = false;
  String? _sessionsError;

  SessionInfo? _selectedSession;
  final List<ExchangeView> _exchanges = [];
  final Map<String, ExchangeView> _exchangesById = {};
  int _exchangeTotal = 0;
  bool _exchangesLoading = false;
  String? _exchangesError;
  CaptureStatsInfo _stats = CaptureStatsInfo.empty;

  String _searchQuery = '';
  String _searchMethod = '';
  int _searchStatusClass = 0;
  String _searchHostContains = '';
  bool _searchErrorsOnly = false;
  List<ExchangeView> _searchResults = const [];
  int _searchTotal = 0;
  bool _searchLoading = false;
  String? _searchError;
  int _searchGeneration = 0;

  String? _harSessionId;
  String? _harError;
  String? _harNotice;

  CompanionStatus get status => _status;
  StoredCompanion? get companion => _companion;
  String? get lastError => _lastError;
  String? get pairError => _pairError;
  bool get needsPairing =>
      _status == CompanionStatus.unpaired || _status == CompanionStatus.revoked;

  bool get isConnected => _status == CompanionStatus.connected;
  bool get isBusy =>
      _status == CompanionStatus.starting ||
      _status == CompanionStatus.pairing ||
      _status == CompanionStatus.connecting;

  /// True while on-device capture may open tunnels over the desktop link.
  bool get canCapturePhoneTraffic =>
      _status == CompanionStatus.connected && _client != null;

  bool get isReconnecting => _status == CompanionStatus.reconnecting;
  int get reconnectAttempt => _backoff.attempt;

  List<SessionInfo> get sessions => List.unmodifiable(_sessions);
  bool get sessionsLoading => _sessionsLoading;
  String? get sessionsError => _sessionsError;

  SessionInfo? get selectedSession => _selectedSession;
  List<ExchangeView> get exchanges => List.unmodifiable(_exchanges);
  int get exchangeTotal =>
      _exchangeTotal > _exchanges.length ? _exchangeTotal : _exchanges.length;
  bool get exchangesLoading => _exchangesLoading;
  String? get exchangesError => _exchangesError;
  CaptureStatsInfo get stats => _stats;

  /// Active search text (trimmed). Empty means the view is the live list,
  /// unless a status/error filter is active.
  String get searchQuery => _searchQuery;
  String get searchMethod => _searchMethod;
  int get searchStatusClass => _searchStatusClass;
  String get searchHostContains => _searchHostContains;
  bool get searchErrorsOnly => _searchErrorsOnly;
  List<ExchangeView> get searchResults => List.unmodifiable(_searchResults);
  int get searchTotal => _searchTotal;
  bool get searchLoading => _searchLoading;
  String? get searchError => _searchError;

  bool get isSearchActive =>
      _searchQuery.isNotEmpty ||
      _searchMethod.isNotEmpty ||
      _searchStatusClass != 0 ||
      _searchHostContains.isNotEmpty ||
      _searchErrorsOnly;

  /// The session whose HAR export is currently running, if any.
  String? get exportingSessionId => _harSessionId;
  bool get isExportingHar => _harSessionId != null;
  String? get harError => _harError;
  String? get harNotice => _harNotice;

  String get desktopName => 'Desktop';

  String get desktopAuthority => _companion?.authority ?? '';

  ExchangeView? exchangeById(String id) {
    final live = _exchangesById[id];
    if (live != null) return live;
    for (final view in _searchResults) {
      if (view.id == id) return view;
    }
    return null;
  }

  // ---------------------------------------------------------------- lifecycle

  /// Loads stored credentials (if any) and opens the capture channel.
  Future<void> start() async {
    _status = CompanionStatus.starting;
    _notify();
    try {
      final stored = await _store.load();
      if (stored == null) {
        _status = CompanionStatus.unpaired;
        _notify();
        return;
      }
      _companion = stored;
      await _connect(initial: true);
    } on Object catch (error) {
      _status = CompanionStatus.unpaired;
      _pairError = classifyError(error).message;
      _notify();
    }
  }

  /// Claims [target] over pinned TLS, then opens the capture channel.
  Future<void> pair(PairingTarget target) async {
    if (_status == CompanionStatus.pairing) return;
    _status = CompanionStatus.pairing;
    _pairError = null;
    _lastError = null;
    _notify();

    StoredCompanion? claimed;
    PairingGateway? gateway;
    try {
      gateway = _pairingFactory(target);
      claimed = await gateway.claim(
        target,
        deviceName: _deviceName(),
        deviceKey: _deviceKey(),
      );
    } on Object catch (error) {
      _status = CompanionStatus.unpaired;
      _pairError = classifyError(error).message;
      _notify();
      return;
    } finally {
      await gateway?.close();
    }

    try {
      await _store.save(claimed);
    } on Object catch (error) {
      _status = CompanionStatus.unpaired;
      _pairError =
          'Could not store the pairing securely on this device: '
          '${classifyError(error).message}';
      _notify();
      return;
    }

    _companion = claimed;
    _pairError = null;
    await _connect(initial: true);
  }

  Future<void> _connect({required bool initial}) async {
    final companion = _companion;
    if (companion == null) return;
    _status = initial
        ? CompanionStatus.connecting
        : CompanionStatus.reconnecting;
    _notify();

    final CompanionClient client;
    try {
      client = _clientFactory(companion);
    } on Object catch (error) {
      await _handleFailure(classifyError(error), autoReconnect: false);
      return;
    }
    await _adoptOrFail(client);
  }

  Future<void> _adoptOrFail(CompanionClient client) async {
    try {
      final sessions = await client.listSessions(limit: 50);
      await _adopt(client, sessions);
    } on Object catch (error) {
      await _safeClose(client);
      await _handleFailure(classifyError(error), autoReconnect: true);
    }
  }

  Future<void> _adopt(
    CompanionClient client,
    List<SessionInfo> sessions,
  ) async {
    final previous = _client;
    _client = client;
    if (previous != null && !identical(previous, client)) {
      await _safeClose(previous);
    }
    _sessions = sessions;
    _sessionsError = null;
    _status = CompanionStatus.connected;
    _lastError = null;
    _backoff.reset();
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _notify();

    final selected = _selectedSession;
    if (selected != null) {
      if (isSearchActive) {
        await refreshSearch();
      } else {
        await refreshExchanges(silent: true);
      }
      if (selected.isOpen) _subscribe();
    }
  }

  Future<void> _handleFailure(
    CompanionException error, {
    required bool autoReconnect,
  }) async {
    _lastError = error.message;
    if (error.isUnauthorized) {
      await _forgetCredentials(
        CompanionStatus.revoked,
        'This device was disconnected from the desktop. Pair again to '
        'reconnect.',
      );
      return;
    }
    if (error.isPinMismatch) {
      await _forgetCredentials(
        CompanionStatus.revoked,
        'The desktop certificate no longer matches the pinned fingerprint. '
        'Pair again to establish a trusted connection.',
      );
      return;
    }
    if (!autoReconnect || _companion == null) {
      _status = CompanionStatus.offline;
      _notify();
      return;
    }
    _scheduleReconnect();
  }

  Future<void> _forgetCredentials(
    CompanionStatus status,
    String message,
  ) async {
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    await _cancelStream();
    final client = _client;
    _client = null;
    if (client != null) await _safeClose(client);
    await _store.clear();
    _companion = null;
    _sessions = const [];
    _selectedSession = null;
    _exchanges.clear();
    _exchangesById.clear();
    _exchangeTotal = 0;
    _stats = CaptureStatsInfo.empty;
    _resetSearchState();
    _pairError = message;
    _lastError = null;
    _status = status;
    _notify();
  }

  void _scheduleReconnect() {
    if (_disposed || _companion == null) return;
    if (_reconnectTimer != null) return;
    final delay = _backoff.next();
    _status = CompanionStatus.reconnecting;
    _notify();
    _reconnectTimer = Timer(delay, () {
      _reconnectTimer = null;
      unawaited(_attemptReconnect());
    });
  }

  Future<void> _attemptReconnect() async {
    if (_disposed || _reconnecting || _companion == null) return;
    _reconnecting = true;
    try {
      final client = _clientFactory(_companion!);
      await _adoptOrFail(client);
    } on Object catch (error) {
      await _handleFailure(classifyError(error), autoReconnect: true);
    } finally {
      _reconnecting = false;
    }
  }

  /// Manual retry (also called when the app resumes). Resets the backoff.
  Future<void> retryNow() async {
    if (_companion == null ||
        _status == CompanionStatus.pairing ||
        _status == CompanionStatus.starting) {
      return;
    }
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _backoff.reset();
    _lastError = null;
    _status = CompanionStatus.reconnecting;
    _notify();
    await _attemptReconnect();
  }

  /// Called by the app lifecycle observer when the app returns to foreground.
  void onAppResumed() {
    if (_disposed) return;
    if (_companion == null) return;
    if (_status == CompanionStatus.connected) {
      if (_selectedSession != null && _stream == null) _subscribe();
      return;
    }
    unawaited(retryNow());
  }

  Future<void> disconnect() async {
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    await _cancelStream();
    final client = _client;
    _client = null;
    if (client != null) await _safeClose(client);
    await _store.clear();
    _companion = null;
    _sessions = const [];
    _sessionsError = null;
    _selectedSession = null;
    _exchanges.clear();
    _exchangesById.clear();
    _exchangeTotal = 0;
    _stats = CaptureStatsInfo.empty;
    _resetSearchState();
    _pairError = null;
    _lastError = null;
    _status = CompanionStatus.unpaired;
    _notify();
  }

  // ---------------------------------------------------------------- sessions

  Future<void> refreshSessions({bool silent = false}) async {
    final client = _client;
    if (client == null || _status != CompanionStatus.connected) return;
    if (!silent) {
      _sessionsLoading = true;
      _sessionsError = null;
      _notify();
    }
    try {
      _sessions = await client.listSessions(limit: 50);
      _sessionsError = null;
    } on Object catch (error) {
      final failure = classifyError(error, pinMismatch: false);
      _sessionsError = failure.message;
      await _handleFailure(failure, autoReconnect: true);
    } finally {
      _sessionsLoading = false;
      _notify();
    }
  }

  Future<void> selectSession(SessionInfo session) async {
    _selectedSession = session;
    _exchanges.clear();
    _exchangesById.clear();
    _exchangeTotal = 0;
    _exchangesError = null;
    _stats = CaptureStatsInfo.empty;
    _resetSearchState();
    _harError = null;
    _harNotice = null;
    _notify();
    if (session.isOpen) _subscribe();
    await refreshExchanges();
  }

  void clearSelectedSession() {
    _selectedSession = null;
    unawaited(_cancelStream());
    _exchanges.clear();
    _exchangesById.clear();
    _exchangeTotal = 0;
    _exchangesError = null;
    _stats = CaptureStatsInfo.empty;
    _resetSearchState();
    _harError = null;
    _harNotice = null;
    _notify();
  }

  Future<void> refreshExchanges({bool silent = false}) async {
    final client = _client;
    final session = _selectedSession;
    if (client == null || session == null) return;
    if (!silent) {
      _exchangesLoading = true;
      _exchangesError = null;
      _notify();
    }
    try {
      final page = await client.sessionExchanges(session.id, limit: 200);
      _mergeStored(page);
      _exchangeTotal = page.total;
      _exchangesError = null;
    } on Object catch (error) {
      final failure = classifyError(error);
      _exchangesError = failure.message;
      await _handleFailure(failure, autoReconnect: true);
    } finally {
      _exchangesLoading = false;
      _notify();
    }
  }

  // ---------------------------------------------------------------- search

  /// Runs a stored-exchange search scoped to the selected session.
  ///
  /// A newer search, a session switch, or [clearSearch] invalidates an
  /// in-flight response so older results cannot replace newer ones.
  Future<void> searchExchanges(
    String query, {
    String? method,
    int statusClass = 0,
    String? hostContains,
    bool errorsOnly = false,
  }) async {
    final client = _client;
    final session = _selectedSession;
    if (client == null || session == null) return;

    final generation = ++_searchGeneration;
    _searchQuery = query.trim();
    _searchMethod = (method ?? '').trim().toUpperCase();
    _searchStatusClass = statusClass;
    _searchHostContains = (hostContains ?? '').trim();
    _searchErrorsOnly = errorsOnly;
    _searchResults = const [];
    _searchTotal = 0;
    _searchError = null;
    _searchLoading = true;
    _notify();

    try {
      final page = await client.searchExchanges(
        _searchQuery,
        sessionId: session.id,
        method: _searchMethod,
        statusClass: _searchStatusClass,
        hostContains: _searchHostContains,
        limit: 200,
      );
      if (generation != _searchGeneration || _disposed) return;
      final results = _searchErrorsOnly
          ? page.exchanges
                .where((exchange) => exchange.failed || exchange.status >= 400)
                .toList(growable: false)
          : page.exchanges;
      _searchResults = results;
      _searchTotal = _searchErrorsOnly ? results.length : page.total;
      _searchError = null;
    } on Object catch (error) {
      if (generation != _searchGeneration || _disposed) return;
      final failure = classifyError(error);
      _searchError = failure.message;
      await _handleFailure(failure, autoReconnect: true);
    } finally {
      if (generation == _searchGeneration && !_disposed) {
        _searchLoading = false;
        _notify();
      }
    }
  }

  /// Re-runs the active search, or refreshes the live list when none is set.
  Future<void> refreshSearch() {
    if (!isSearchActive) return refreshExchanges();
    return searchExchanges(
      _searchQuery,
      method: _searchMethod.isEmpty ? null : _searchMethod,
      statusClass: _searchStatusClass,
      hostContains: _searchHostContains.isEmpty ? null : _searchHostContains,
      errorsOnly: _searchErrorsOnly,
    );
  }

  /// Leaves search mode and returns to the live list.
  void clearSearch() {
    if (!isSearchActive &&
        !_searchLoading &&
        _searchResults.isEmpty &&
        _searchError == null) {
      return;
    }
    _resetSearchState();
    _notify();
  }

  void _resetSearchState() {
    _searchGeneration++;
    _searchQuery = '';
    _searchMethod = '';
    _searchStatusClass = 0;
    _searchHostContains = '';
    _searchErrorsOnly = false;
    _searchResults = const [];
    _searchTotal = 0;
    _searchLoading = false;
    _searchError = null;
  }

  // ---------------------------------------------------------------- export

  /// Builds a HAR on the desktop, writes it locally and opens the share sheet.
  Future<bool> shareSessionHar(SessionInfo session) async {
    final client = _client;
    if (client == null) {
      _harError = 'Connect to the desktop before exporting a session.';
      _harNotice = null;
      _notify();
      return false;
    }
    if (_harSessionId != null) return false;

    _harSessionId = session.id;
    _harError = null;
    _harNotice = null;
    _notify();
    try {
      final bytes = await client.exportSession(session.id);
      if (_disposed) return false;
      final fileName = harFileName(session.name);
      final path = await _harWriter(fileName, bytes);
      if (_disposed) return false;
      await _harSharer(path, fileName);
      if (_disposed) return false;
      _harNotice = 'HAR ready to share: $fileName';
      return true;
    } on Object catch (error) {
      if (_disposed) return false;
      final failure = classifyError(error);
      _harError = failure.message;
      if (failure.isUnauthorized || failure.isPinMismatch) {
        await _handleFailure(failure, autoReconnect: false);
      }
      return false;
    } finally {
      if (!_disposed) {
        _harSessionId = null;
        _notify();
      }
    }
  }

  void clearHarFeedback() {
    if (_harError == null && _harNotice == null) return;
    _harError = null;
    _harNotice = null;
    _notify();
  }

  void _mergeStored(ExchangePage page) {
    for (final stored in page.exchanges) {
      final existing = _exchangesById[stored.id];
      if (existing == null) {
        _exchangesById[stored.id] = stored;
        _exchanges.add(stored);
      } else {
        _mergeInto(existing, stored);
      }
    }
    _exchanges.sort((a, b) {
      final left = a.startedAt?.millisecondsSinceEpoch ?? 0;
      final right = b.startedAt?.millisecondsSinceEpoch ?? 0;
      if (left == right) return 0;
      return right.compareTo(left);
    });
  }

  void _mergeInto(ExchangeView target, ExchangeView source) {
    if (target.method.isEmpty) target.method = source.method;
    if (target.url.isEmpty) target.url = source.url;
    if (target.status == 0) target.status = source.status;
    target.startedAt ??= source.startedAt;
    if (target.durationMs == 0) target.durationMs = source.durationMs;
    if (target.requestBodyBytes == 0) {
      target.requestBodyBytes = source.requestBodyBytes;
    }
    if (target.responseBodyBytes == 0) {
      target.responseBodyBytes = source.responseBodyBytes;
    }
    if (target.requestHeaders.isEmpty) {
      target.requestHeaders = source.requestHeaders;
    }
    if (target.responseHeaders.isEmpty) {
      target.responseHeaders = source.responseHeaders;
    }
    target.requestBody ??= source.requestBody;
    target.responseBody ??= source.responseBody;
    if (target.httpVersion.isEmpty) target.httpVersion = source.httpVersion;
    target.tls = target.tls || source.tls;
    target.completed = target.completed || source.completed;
  }

  Future<void> togglePause() async {
    final client = _client;
    final session = _selectedSession;
    if (client == null || session == null || !session.isOpen) return;
    final wasPaused = session.isPaused;
    final optimistic = session.copyWith(
      phase: wasPaused ? SessionPhase.recording : SessionPhase.paused,
    );
    _selectedSession = optimistic;
    _replaceSession(optimistic);
    _notify();
    try {
      if (wasPaused) {
        await client.resumeSession(session.id);
      } else {
        await client.pauseSession(session.id);
      }
      _lastError = null;
    } on Object catch (error) {
      _selectedSession = session;
      _replaceSession(session);
      final failure = classifyError(error);
      _lastError = failure.message;
      _notify();
      await _handleFailure(failure, autoReconnect: true);
    }
  }

  void _replaceSession(SessionInfo updated) {
    _sessions = [
      for (final session in _sessions)
        if (session.id == updated.id) updated else session,
    ];
  }

  // ---------------------------------------------------------------- stream

  void _subscribe() {
    final client = _client;
    final session = _selectedSession;
    if (client == null || session == null) return;
    final generation = ++_streamGeneration;
    final previous = _stream;
    _stream = client
        .events(sessionId: session.id)
        .listen(
          (event) {
            if (generation != _streamGeneration || _disposed) return;
            _onEvent(event);
          },
          onError: (Object error, StackTrace stack) {
            if (generation != _streamGeneration || _disposed) return;
            _onStreamFailure(error);
          },
          onDone: () {
            if (generation != _streamGeneration || _disposed) return;
            _onStreamDone();
          },
        );
    if (previous != null) unawaited(previous.cancel());
  }

  Future<void> _cancelStream() async {
    _streamGeneration++;
    final stream = _stream;
    _stream = null;
    if (stream != null) await stream.cancel();
  }

  void _onStreamFailure(Object error) {
    final failure = classifyError(error);
    _lastError = failure.message;
    if (failure.isUnauthorized || failure.isPinMismatch) {
      unawaited(_handleFailure(failure, autoReconnect: false));
      return;
    }
    _status = CompanionStatus.reconnecting;
    _notify();
    _scheduleReconnect();
  }

  void _onStreamDone() {
    if (_status != CompanionStatus.connected) return;
    _status = CompanionStatus.reconnecting;
    _notify();
    _scheduleReconnect();
  }

  void _onEvent(proto.CaptureEvent event) {
    if (event.hasStats()) {
      final stats = event.stats;
      _stats = CaptureStatsInfo(
        totalRequests: stats.totalRequests.toInt(),
        totalBytes: stats.totalBytes.toInt(),
        activeConnections: stats.activeConnections,
        droppedEvents: stats.droppedEvents,
      );
      _notify();
      return;
    }

    if (event.hasStarted()) {
      final started = event.started;
      if (started.exchangeId.isEmpty) return;
      final existing = _exchangesById[started.exchangeId];
      if (existing == null) {
        final view = exchangeViewFromStarted(started);
        _exchangesById[view.id] = view;
        _exchanges.insert(0, view);
        if (_exchangeTotal < _exchanges.length) {
          _exchangeTotal = _exchanges.length;
        }
      } else {
        _mergeInto(existing, exchangeViewFromStarted(started));
      }
      _notify();
      return;
    }

    final String id = _eventExchangeId(event);
    if (id.isEmpty) return;
    final view = _exchangesById[id] ?? _placeholder(id);
    if (event.hasHeaders()) {
      applyHeaders(view, event.headers);
    } else if (event.hasBody()) {
      applyBody(view, event.body);
    } else if (event.hasCompleted()) {
      applyCompleted(view, event.completed);
    } else if (event.hasFailed()) {
      applyFailed(view, event.failed);
    } else {
      return;
    }
    _notify();
  }

  String _eventExchangeId(proto.CaptureEvent event) {
    if (event.hasHeaders()) return event.headers.exchangeId;
    if (event.hasBody()) return event.body.exchangeId;
    if (event.hasCompleted()) return event.completed.exchangeId;
    if (event.hasFailed()) return event.failed.exchangeId;
    return '';
  }

  ExchangeView _placeholder(String id) {
    final view = ExchangeView(id: id);
    _exchangesById[id] = view;
    _exchanges.insert(0, view);
    return view;
  }

  // ---------------------------------------------------------------- bodies

  /// Fetches up to [limit] bytes of a captured body.
  Future<Uint8List> loadBlob(
    BodyRefInfo ref, {
    int limit = bodyDisplayLimit,
  }) async {
    final client = _client;
    if (client == null) {
      throw const CompanionException(
        CompanionFailure.unavailable,
        'Not connected to the desktop.',
      );
    }
    final length = ref.size > 0 ? min(ref.size, limit) : limit;
    try {
      return await client.getBlobRange(ref.blobId, length: length);
    } on Object catch (error) {
      final failure = classifyError(error);
      await _handleFailure(failure, autoReconnect: true);
      throw failure;
    }
  }

  // ---------------------------------------------------------------- capture

  /// Opens one proxy-byte tunnel for the phone-local proxy.
  Future<ProxyTunnel> openCaptureTunnel() async {
    final client = _client;
    if (client == null || _status != CompanionStatus.connected) {
      throw const CompanionException(
        CompanionFailure.unavailable,
        'Connect to the desktop before capturing phone traffic.',
      );
    }
    try {
      return await client.openProxyTunnel();
    } on Object catch (error) {
      final failure = classifyError(error);
      if (failure.isUnauthorized || failure.isPinMismatch) {
        await _handleFailure(failure, autoReconnect: false);
      }
      throw failure;
    }
  }

  /// Fetches the desktop CA certificate used for on-device HTTPS capture.
  Future<String> fetchCaCertificatePem() async {
    final client = _client;
    if (client == null || _status != CompanionStatus.connected) {
      throw const CompanionException(
        CompanionFailure.unavailable,
        'Connect to the desktop before installing its CA certificate.',
      );
    }
    try {
      return await client.getCaCertificatePem();
    } on Object catch (error) {
      final failure = classifyError(error);
      if (failure.isUnauthorized || failure.isPinMismatch) {
        await _handleFailure(failure, autoReconnect: false);
      }
      throw failure;
    }
  }

  // ---------------------------------------------------------------- helpers

  Future<void> _safeClose(CompanionClient client) async {
    try {
      await client.close();
    } on Object {
      // A dead channel is already closed as far as the UI is concerned.
    }
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _reconnectTimer?.cancel();
    _streamGeneration++;
    final stream = _stream;
    _stream = null;
    if (stream != null) unawaited(stream.cancel());
    final client = _client;
    _client = null;
    if (client != null) unawaited(_safeClose(client));
    super.dispose();
  }
}
