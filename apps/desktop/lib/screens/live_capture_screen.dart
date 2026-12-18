/// Live capture: the Phase 2 spike screen bound to the daemon.
///
/// Deliberately shares the design language with the Phase 0 spike
/// (`capture_spike.dart`) and the row/header widgets from `capture_row.dart`,
/// but reads rows from [LiveCaptureSource] instead of sample data.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io' show Directory, File, Platform;
import 'dart:ui' show AppExitResponse;

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../data/capture_sample.dart';
import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../design/tooltip.dart';
import '../src/ai/ai_assist_settings.dart';
import '../src/app_version.dart';
import '../src/api/api_models.dart';
import '../src/api/api_secrets.dart';
import '../src/api/api_workspace.dart';
import '../src/annotations/annotation_store.dart';
import '../src/api/openapi_contract.dart';
import '../src/auth/cookie_jar.dart';
import '../src/auth/cookies.dart';
import '../src/auth/jwt.dart';
import '../src/daemon/daemon_launcher.dart';
import '../src/daemon/daemon_supervisor.dart';
import '../src/daemon/live_capture.dart';
import '../src/editor/monaco_pane.dart';
import '../src/grpc/proto_schema_store.dart';
import '../src/rules/mock_model.dart';
import '../src/rules/pause_condition_store.dart';
import '../src/rules/pause_conditions.dart';
import '../src/rules/rules_model.dart';
import '../src/share/share_report.dart';
import '../src/share/team_share_settings.dart';
import '../src/platform/app_shell.dart';
import '../src/platform/macos_system.dart';
import '../src/platform/platform_labels.dart';
import '../src/platform/platform_paths.dart';
import '../src/platform/platform_system.dart';
import '../src/plugins/plugin.dart';
import '../src/plugins/plugin_hook.dart';
import '../src/plugins/plugin_runner_factory.dart';
import '../src/plugins/plugin_store.dart';
import '../src/proto/htk.pb.dart';
import '../src/ui/app_settings.dart';
import '../src/ui/appearance.dart';
import '../src/ui/capture_actions.dart';
import '../src/ui/capture_filter.dart';
import '../src/ui/code_snippets.dart';
import '../src/ui/exchange_diagnosis.dart';
import '../src/ui/exchange_diff.dart';
import '../src/ui/exchange_timeline.dart';
import '../src/ui/saved_views.dart';
import '../src/daemon/htk_client.dart';
import '../src/diagnostics/diagnostics_report.dart';
import 'body_inspector_view.dart';
import 'api_client_page.dart';
import 'capture_filter_bar.dart';
import 'capture_row.dart';
import 'command_palette.dart';
import 'daemon_connect_panel.dart';
import 'exchange_explainer_dialog.dart';
import 'devices_page.dart';
import 'har_import_page.dart';
import 'frame_list.dart';
import 'proto_schema_dialog.dart';
import 'mocks_overlay.dart';
import 'sse_event_list.dart';
import 'rules_overlay.dart';
import 'paused_overlay.dart';
import 'code_snippet_dialog.dart';
import 'cookie_jar_dialog.dart';
import 'export_plugin_dialog.dart';
import 'jwt_details_dialog.dart';
import 'openapi_contract_dialog.dart';
import 'plugins_section.dart';
import 'response_diff_dialog.dart';
import 'run_plugin_dialog.dart';
import 'share_report_dialog.dart';
import 'view_plugin_dialog.dart';

enum _InspectorTab { overview, headers, body, frames, events }

/// Which captured body the Body tab shows.
enum _BodySide { request, response }

/// How a text response body is presented: the content-aware viewer or the
/// editable Monaco/plain-text pane.
enum _BodyMode { view, edit }

/// Top-level content selected by the rail. Capture keeps the list + inspector;
/// every other section replaces the content area with a page (no modal scrim).
enum _Section {
  capture,
  api,
  rules,
  paused,
  system,
  devices,
  settings,
  harImport,
}

class LiveCaptureScreen extends StatefulWidget {
  const LiveCaptureScreen({
    super.key,
    this.connect,
    this.system,
    this.startDaemon,
    this.monacoEnabled = true,
    this.bodyController,
    this.viewsPath,
    this.appShell,
    this.daemonSupervisor,
    this.appearance,
    this.diagnosticsDirectory,
    this.appLogPath,
    this.shareDirectory,
    this.pluginExportDirectory,
    this.mocksPath,
    this.mockStore,
    this.annotationsPath,
    this.annotationStore,
    this.cookieJarPath,
    this.cookieJarStore,
    this.pluginsPath,
    this.pluginStore,
    this.pluginHookRunnerFactory,
    this.pauseConditionsPath,
    this.pauseConditionStore,
  });

  /// Overridable for tests and for pointing at a different daemon.
  final Future<LiveCaptureSource> Function()? connect;

  /// Overridable for tests; defaults to probing/launching the daemon binary.
  final Future<DaemonLaunchResult> Function()? startDaemon;

  /// Native menu-bar/login-item bridge. Created as a no-op when omitted.
  final AppShell? appShell;

  /// Supervises the bundled daemon. Created (but not started) when omitted.
  final DaemonSupervisor? daemonSupervisor;

  /// Appearance preference (system/dark/light). A local, non-persistent
  /// controller is created when omitted (tests and embedded use).
  final AppearanceController? appearance;

  /// System integration (proxy/trust); injectable for tests.
  final SystemIntegration? system;

  /// Tests disable the WebView-hosted editor (no platform channel).
  final bool monacoEnabled;

  /// Overridable for tests; the screen owns a controller otherwise.
  final MonacoController? bodyController;

  /// Overrides `~/.htk/views.json`; tests point this at a temp directory.
  final String? viewsPath;

  /// Where **Export diagnostics** writes. Defaults to `~/Downloads`; tests
  /// point this at a temp directory.
  final String? diagnosticsDirectory;

  /// Overrides `~/.htk/app.log` for diagnostics; tests point this at a temp
  /// file so the report is deterministic.
  final String? appLogPath;

  /// Where **Share report** saves Markdown/HTML. Defaults to `~/Downloads`;
  /// tests point this at a temp directory.
  final String? shareDirectory;

  /// Where plugin **Export** saves text. Defaults to `~/Downloads`; tests point
  /// this at a temp directory.
  final String? pluginExportDirectory;

  /// Overrides `~/.htk/mocks.json`; tests point this at a temp file.
  final String? mocksPath;

  /// Overrides the store entirely; widget tests use an in-memory copy.
  final MockStore? mockStore;

  /// Overrides `~/.htk/annotations.json`; tests point this at a temp file.
  final String? annotationsPath;

  /// Overrides the annotation store entirely for widget tests.
  final AnnotationStore? annotationStore;

  /// Overrides `~/.htk/cookies.json`; tests point this at a temp file.
  final String? cookieJarPath;

  /// Overrides the cookie jar store entirely for widget tests.
  final CookieJarStore? cookieJarStore;

  /// Overrides `~/.htk/plugins.json`; tests point this at a temp file.
  final String? pluginsPath;

  /// Overrides the plugin store entirely for widget tests.
  final PluginStore? pluginStore;

  /// Test seam for the WebView-backed hook runner. Production creates a
  /// WebView runner only when the Run-plugin dialog opens.
  final PluginHookRunner Function()? pluginHookRunnerFactory;

  /// Overrides `~/.htk/pause_conditions.json`; tests point this at a temp
  /// file.
  final String? pauseConditionsPath;

  /// Overrides the desktop breakpoint-condition store entirely; widget tests
  /// use an in-memory copy.
  final PauseConditionStore? pauseConditionStore;

  @override
  State<LiveCaptureScreen> createState() => _LiveCaptureScreenState();
}

class _LiveCaptureScreenState extends State<LiveCaptureScreen> {
  LiveCaptureSource? _source;
  String? _error;
  bool _connecting = true;
  late final SystemIntegration _system =
      widget.system ?? defaultSystemIntegration();
  _Section _section = _Section.capture;

  /// Collections, drafts, the last send and history. Owned here so switching
  /// rail sections does not discard a half-written request. Secrets go to the
  /// macOS Keychain through the shell channel.
  late final ApiWorkspaceController _api = ApiWorkspaceController(
    secretStore: _shell.canStoreSecrets
        ? KeychainSecretStore(_shell)
        : MemorySecretStore(),
  );

  /// Scroll offset of the capture list when the rail leaves Capture, restored
  /// when it returns so navigation does not jump to the top.
  double _captureOffset = 0;
  bool _setupBusy = false;
  bool _orphanProxy = false;
  bool _sessionsOpen = false;
  bool _confirmNewSession = false;
  bool _shareOpen = false;
  ShareReport? _shareReport;
  bool _snippetOpen = false;
  SnippetRequest? _snippetRequest;
  bool _diffOpen = false;
  String? _diffText;
  bool _contractOpen = false;
  ContractRequest? _contractRequest;
  bool _jwtOpen = false;
  JwtToken? _jwtToken;
  CapturedExchange? _explainExchange;
  late final AiAssistSettingsStore _aiSettingsStore = AiAssistSettingsStore(
    secrets: _shell.canStoreSecrets
        ? KeychainSecretStore(_shell)
        : MemorySecretStore(),
  );
  OpenApiContract? _contract;
  String? _contractSource;
  String? _harInitialSource;
  bool _harAutoImport = false;
  late final MockStore _mockStore;
  List<MockEntry> _mocks = const [];
  bool _mocksOpen = false;
  bool _mocksBusy = false;
  String? _mocksError;
  String? _mocksStatus;
  late final AnnotationStore _annotationStore;
  Map<String, ExchangeAnnotation> _annotations = const {};
  late final CookieJarStore _cookieJarStore =
      widget.cookieJarStore ?? CookieJarStore(path: widget.cookieJarPath);
  bool _cookieJarOpen = false;
  String _cookieJarHost = '';
  Map<String, String> _cookieJarRequestHeaders = const {};
  Map<String, String> _cookieJarResponseHeaders = const {};
  late final PluginStore _pluginStore =
      widget.pluginStore ?? PluginStore(path: widget.pluginsPath);
  PluginHookRunner? _pluginRunner;
  bool _pluginRunOpen = false;
  Map<String, Object?>? _pluginRunInput;
  String _pluginRunLabel = '';
  PluginHookRunner? _pluginViewRunner;
  bool _pluginViewOpen = false;
  Map<String, Object?>? _pluginViewInput;
  String _pluginViewLabel = '';
  PluginHookRunner? _pluginExportRunner;
  bool _pluginExportOpen = false;
  Map<String, Object?>? _pluginExportInput;
  String _pluginExportLabel = '';
  bool _startingDaemon = false;
  bool _restartingDaemon = false;
  String? _restartStatus;
  String? _restartError;
  bool _onboardingDismissed = false;
  List<PausedRequest> _paused = const [];
  int _pausedCount = 0;
  Timer? _pausePoll;
  bool _pausePollBusy = false;
  late final PauseConditionStore _pauseConditionStore =
      widget.pauseConditionStore ??
      PauseConditionStore(path: widget.pauseConditionsPath);
  Map<String, CaptureRule> _pauseRulesByName = const {};
  Map<String, PauseConditions> _pauseConditionsByRule = const {};
  DateTime? _pauseRulesLoadedAt;
  bool _pauseRulesBusy = false;
  final Set<String> _autoResumedPauseIds = {};
  String? _pauseAutoResumeStatus;
  String? _pauseAutoResumeError;
  bool _replayBusy = false;
  String? _replayStatus;
  List<WebSocketFrame> _frames = const [];
  bool _framesLoading = false;
  String? _framesError;

  /// Whether the daemon still relays the selected exchange's socket, from the
  /// last frame fetch. Gates the composer.
  bool _framesLive = false;

  /// Daemon cap for one injected frame payload.
  int _framesMaxPayload = defaultMaxFramePayloadBytes;
  List<SseEvent> _sseEvents = const [];
  bool _sseLoading = false;
  String? _sseError;
  int _sseTotal = 0;
  String? _sseExchangeId;
  int _inspectorSseRevision = 0;
  late final MonacoController _bodyController =
      widget.bodyController ?? MonacoController();

  /// Body-tab state. Scoped to one selected exchange: side and mode return to
  /// Response/View, and the request-body fetch marker and edit marker reset.
  _BodySide _bodySide = _BodySide.response;
  _BodyMode _bodyMode = _BodyMode.view;
  String? _bodyExchangeId;
  String? _bodyEditFor;
  String? _requestBodyLoadFor;

  /// Request-header edits for the selected exchange only. Replaced (and
  /// discarded) when another row is selected or the session changes.
  _HeaderDraft? _headerDraft;
  String? _orphanService;
  bool _proxyEnabledByUs = false;
  late final AppLifecycleListener _lifecycle;

  /// Native shell (menu bar, login item) and the daemon supervisor. Both are
  /// created as inert defaults when the app root did not inject them.
  late final AppShell _shell = widget.appShell ?? AppShell.unavailable();
  late final AppearanceController _appearance =
      widget.appearance ?? AppearanceController();
  late final bool _ownsAppearance = widget.appearance == null;
  late final DaemonSupervisor _supervisor =
      widget.daemonSupervisor ?? DaemonSupervisor();
  late final bool _ownsSupervisor = widget.daemonSupervisor == null;

  /// Set once a supervisor start has triggered a reconnect, so a daemon that
  /// keeps failing does not loop the UI through connect attempts.
  bool _supervisorRetried = false;
  String? _daemonVersion;
  String? _setupError;
  String? _service;
  ProxyStatus? _proxy;
  bool? _trusted;
  int _lastRowCount = 0;
  final ScrollController _scroll = ScrollController();
  final TextEditingController _searchController = TextEditingController();
  final TextEditingController _jumpController = TextEditingController();

  /// Rebuild scopes: live row updates touch the list, command bar and status
  /// bar, not the inspector. Each bar has its own notifier so row-body/SSE
  /// churn does not rebuild UI whose inputs did not change. Follow only
  /// rebuilds the command-bar toggle.
  final ValueNotifier<int> _listRevision = ValueNotifier<int>(0);
  final ValueNotifier<int> _commandBarRevision = ValueNotifier<int>(0);
  final ValueNotifier<int> _statusBarRevision = ValueNotifier<int>(0);
  final ValueNotifier<int> _inspectorRevision = ValueNotifier<int>(0);
  final ValueNotifier<bool> _follow = ValueNotifier<bool>(true);

  /// Previous source-derived inputs for side-effecting sync work. Row-only
  /// notifications must not repeat shell IPC, pause polling or proxy probes.
  CaptureClient? _lastApiClient;
  bool? _lastApiConnected;
  LiveCaptureSource? _pausePollSource;
  bool? _pausePollConnected;
  LiveCaptureSource? _orphanCheckSource;
  bool? _orphanCheckConnected;
  Object? _lastShellSnapshot;
  Object? _lastListSnapshot;
  Object? _lastCommandBarSnapshot;
  Object? _lastStatusBarSnapshot;

  /// Last inspector inputs; used to skip inspector rebuilds for row bursts
  /// that do not change the selected exchange.
  String? _inspectorId;
  CapturedExchange? _inspectorExchange;
  bool _inspectorBodyLoading = false;
  String? _inspectorBodyError;
  Uint8List? _inspectorBodyBytes;
  bool _inspectorRequestBodyLoading = false;
  String? _inspectorRequestBodyError;
  Uint8List? _inspectorRequestBodyBytes;

  /// Cached filtered projection keyed by source revision, filter, session and
  /// annotation map (tags can be edited without changing the source).
  LiveCaptureSource? _filterCacheSource;
  CaptureFilter? _filterCacheFilter;
  int _filterCacheRevision = -1;
  String? _filterCacheSessionId;
  Map<String, ExchangeAnnotation>? _filterCacheAnnotations;
  List<IndexedCapture>? _filterCache;

  /// Session-wide tag chips, cached until the session or annotation map
  /// changes. Counts come from annotations so they include stored exchanges
  /// outside the currently loaded page.
  String? _tagCountSessionId;
  Map<String, ExchangeAnnotation>? _tagCountAnnotations;
  List<CaptureTagCount>? _tagCountCache;

  /// Tags keyed by exchange id across every session. Daemon search spans
  /// sessions and its stored rows carry no session id, so the id is the only
  /// way to attach tags to a search result from another session.
  Map<String, List<String>>? _tagsByExchangeIdCache;
  Map<String, ExchangeAnnotation>? _tagsByExchangeIdAnnotations;

  /// Session the tag filter was last reconciled against, so switching sessions
  /// drops tags that do not exist in the new one.
  String? _filterSessionId;

  /// Client-side filter over whatever rows the source currently holds.
  CaptureFilter _filter = const CaptureFilter();
  final TextEditingController _hostFilterController = TextEditingController();
  final FocusNode _hostFilterFocus = FocusNode(
    debugLabel: 'capture-host-filter',
  );

  /// Named filter sets loaded from [_viewsStore].
  late final SavedViewsStore _viewsStore = SavedViewsStore(
    path: widget.viewsPath,
  );
  List<SavedView> _views = const [];
  String? _viewsError;
  bool _viewsOpen = false;
  final TextEditingController _viewNameController = TextEditingController();

  /// Scope for the whole screen: the primary focus falls back here after a
  /// text field is left, so arrows and Cmd/Ctrl+F keep working.
  final FocusScopeNode _screenScope = FocusScopeNode(
    debugLabel: 'live-capture',
  );
  final FocusNode _searchFocus = FocusNode(debugLabel: 'capture-search');

  /// Devices page key so the command palette can start pairing after it
  /// switches to the Devices section.
  final GlobalKey<DevicesPageState> _devicesKey = GlobalKey<DevicesPageState>();

  /// ⌘K palette and `?` shortcut reference. Both render on the app's own
  /// Overlay (no second Navigator); the screen Stack is a fallback for widget
  /// tests and embedded previews that have no Overlay ancestor.
  final OverlayPortalController _palettePortal = OverlayPortalController(
    debugLabel: 'command-palette',
  );
  bool _paletteOpen = false;
  bool _helpOpen = false;

  Timer? _searchDebounce;
  _InspectorTab _tab = _InspectorTab.body;

  /// How close to the bottom still counts as "at the bottom" when following.
  static const double _followThreshold = 2;

  /// Breakpoint badge polling cadence. One second keeps the rail badge close
  /// to the daemon; opening the Paused page or resolving a breakpoint refreshes
  /// immediately, so the remaining bound is one poll tick (~1 s) for a pause
  /// that arrives while another section is showing.
  static const Duration _pausePollInterval = Duration(seconds: 1);

  /// How long a fetched rule/condition snapshot is reused while a pause stays
  /// open. A new pause count forces an immediate refresh.
  static const Duration _pauseRulesTtl = Duration(seconds: 2);

  @override
  void initState() {
    super.initState();
    _mockStore = widget.mockStore ?? MockStore(path: widget.mocksPath);
    _annotationStore =
        widget.annotationStore ?? AnnotationStore(path: widget.annotationsPath);
    unawaited(_loadAnnotations());
    _scroll.addListener(_onScrollChanged);
    _lifecycle = AppLifecycleListener(onExitRequested: _handleExitRequested);
    _shell.onAction = _onShellAction;
    unawaited(_shell.init());
    _appearance.addListener(_syncNativeAppearance);
    unawaited(_syncNativeAppearance());
    _supervisor.addListener(_onSupervisorChanged);
    unawaited(_loadDaemonVersion());
    unawaited(_syncShell());
    unawaited(_loadViews());
    _connect();
  }

  Future<void> _connect() async {
    try {
      final source = await (widget.connect ?? LiveCaptureSource.connect)();
      if (!mounted) {
        source.dispose();
        return;
      }
      final previous = _source;
      source.addListener(_onSourceChanged);
      setState(() {
        _source = source;
        _connecting = false;
        _error = null;
        _bodyExchangeId = source.selectedId;
      });
      _api.setClient(source.client, connected: source.connected);
      _lastApiClient = source.client;
      _lastApiConnected = source.connected;
      if (_section == _Section.api) unawaited(_api.ensureLoaded());
      if (previous != null && !identical(previous, source)) {
        previous.removeListener(_onSourceChanged);
        previous.dispose();
      }
      _supervisorRetried = false;
      _lastRowCount = source.rows.length;
      _pausePollSource = source;
      _pausePollConnected = source.connected;
      _syncPausePolling();
      _orphanCheckSource = source;
      _orphanCheckConnected = source.connected ? true : null;
      unawaited(_syncShell());
      unawaited(_refreshSystem());
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _error = '$exception';
        _connecting = false;
      });
      unawaited(_checkOrphanProxy());
      // The supervisor may have brought the daemon up while this first
      // connect was failing (cold start). Retry once now that it is ready;
      // `_connect` throwing before a source exists used to leave the screen
      // stuck offline until a manual Retry.
      if (_supervisor.running && !_supervisorRetried) {
        _supervisorRetried = true;
        unawaited(_retry());
      }
    }
  }

  /// If the daemon is unreachable but a loopback proxy is still enabled, the
  /// machine cannot browse. Surface it and offer one-click recovery.
  Future<void> _checkOrphanProxy() async {
    if (_source?.connected == true) {
      if (mounted && _orphanProxy) setState(() => _orphanProxy = false);
      return;
    }
    try {
      final service = _service ?? await _system.primaryService();
      final status = service == null
          ? null
          : await _system.proxyStatus(service);
      final orphan =
          status != null && status.enabled && _isLoopback(status.host);
      if (!mounted) return;
      setState(() {
        _service = service;
        _orphanService = service;
        _orphanProxy = orphan;
      });
    } catch (_) {
      // Detection is best-effort; never block the UI on it.
    }
  }

  static bool _isLoopback(String host) =>
      host == '127.0.0.1' || host == 'localhost' || host == '::1';

  Future<void> _disableOrphanProxy() async {
    final service = _orphanService;
    if (service == null) return;
    setState(() => _setupBusy = true);
    try {
      await _system.setProxy(
        service: service,
        host: '127.0.0.1',
        port: 8081,
        enabled: false,
      );
      _proxyEnabledByUs = false;
      if (mounted) setState(() => _orphanProxy = false);
    } catch (exception) {
      if (mounted) setState(() => _setupError = '$exception');
    } finally {
      if (mounted) setState(() => _setupBusy = false);
    }
  }

  Future<AppExitResponse> _handleExitRequested() async {
    if (_proxyEnabledByUs) {
      try {
        final service = _service ?? await _system.primaryService();
        if (service != null) {
          await _system.setProxy(
            service: service,
            host: '127.0.0.1',
            port: 8081,
            enabled: false,
          );
        }
      } catch (_) {
        // Best effort: the exit must not be blocked by a failed prompt.
      }
    }
    // Stop only a daemon this app started; a user-run daemon keeps serving.
    try {
      await _supervisor.stopOwned();
    } catch (_) {
      // Quitting must never hang on process cleanup.
    }
    return AppExitResponse.exit;
  }

  /// Menu actions from the native status item.
  void _onShellAction(AppShellAction action) {
    switch (action) {
      case AppShellAction.pause:
        unawaited(_source?.pause() ?? Future<void>.value());
      case AppShellAction.resume:
        unawaited(_source?.resume() ?? Future<void>.value());
      case AppShellAction.toggleProxy:
        unawaited(_toggleProxy());
      case AppShellAction.openWindow:
        // Native already ordered the window front; keep the current section.
        break;
      case AppShellAction.quit:
        unawaited(_quitFromShell());
    }
  }

  /// Quit initiated from the menu: run the same cleanup as Cmd+Q, then let the
  /// native shell terminate the app.
  Future<void> _quitFromShell() async {
    await _handleExitRequested();
    await _shell.terminateApp();
  }

  /// True while the bundled daemon is still coming up. The first connect can
  /// race the supervisor, and the resulting gRPC error would flash before the
  /// automatic retry; show the starting state instead.
  bool get _daemonStarting =>
      _supervisor.starting ||
      _supervisor.phase == DaemonSupervisorPhase.starting;

  void _onSupervisorChanged() {
    if (!mounted) return;
    // The phase drives the onboarding copy (starting vs failed), so rebuild
    // when it changes even if no retry is needed.
    setState(() {});
    unawaited(_syncShell());
    if (!_supervisor.running) {
      // Wait for readiness: retrying while the daemon is still binding would
      // spend the one automatic retry on another failure.
      if (!_supervisor.owned) _supervisorRetried = false;
      return;
    }
    if (_supervisorRetried || _connecting) return;
    final source = _source;
    if (source == null) {
      // First connect failed before the daemon was ready; retry now.
      _supervisorRetried = true;
      unawaited(_retry());
      return;
    }
    if (source.connected) return;
    // The supervisor brought a daemon up after the first connect failed (the
    // common cold-start case); retry once so the app lands on capture.
    _supervisorRetried = true;
    unawaited(_retry());
  }

  Future<void> _loadDaemonVersion() async {
    final version = await _supervisor.daemonVersion();
    if (!mounted || version == null) return;
    setState(() => _daemonVersion = version);
  }

  /// Keep the native window chrome (title bar, menus) in step with the app
  /// palette; `system` clears the override.
  Future<void> _syncNativeAppearance() =>
      _shell.setAppearance(_appearance.mode.id);

  /// Inputs that the native shell mirrors. Including daemon/proxy/session
  /// identity means reconnects and proxy changes still sync, while row-only
  /// updates keep the snapshot unchanged.
  Object _shellSnapshot() {
    final source = _source;
    final daemon = source?.daemon;
    final proxy = _proxy;
    return (
      source,
      source?.connected ?? false,
      source?.recording ?? false,
      _pausedCount,
      source?.sessionId,
      source?.stateLabel,
      daemon?.proxyHost,
      daemon?.proxyPort,
      daemon?.caPath,
      daemon?.storePath,
      daemon?.h3Address,
      daemon != null && (proxy?.enabled ?? false),
      proxy?.enabled ?? false,
      proxy?.host,
      proxy?.port,
      _service,
    );
  }

  /// Mirror recording/pause/proxy state into the status-item menu.
  Future<void> _syncShell() async {
    _lastShellSnapshot = _shellSnapshot();
    final source = _source;
    final daemon = source?.daemon;
    final proxyOn = daemon != null && (_proxy?.enabled ?? false);
    await _shell.updateCapture(
      recording: source?.recording ?? false,
      pausedCount: _pausedCount,
      systemProxy: proxyOn,
    );
  }

  void _syncShellIfChanged() {
    if (_lastShellSnapshot == _shellSnapshot()) return;
    unawaited(_syncShell());
  }

  Object _listSnapshot(LiveCaptureSource? source) {
    final daemon = source?.daemon;
    final proxy = _proxy;
    return (
      source,
      source?.revision,
      source?.selected,
      source?.rows.length,
      source?.sessionId,
      source?.activeSessionId,
      source?.searching ?? false,
      source?.searchQuery,
      source?.searchError,
      source?.searchLoaded,
      source?.searchTotal,
      source?.searchLoadingMore,
      source?.searching == true && source?.hasMoreSearch == true,
      source?.sessionTotal,
      source?.sessionLoaded,
      source?.sessionLoadingOlder,
      source?.sessionOlderError,
      source?.recording ?? false,
      source?.canControl ?? false,
      source?.connected ?? false,
      source?.reconnecting ?? false,
      source?.reconnectAttempt,
      source?.error,
      daemon?.proxyHost,
      daemon?.proxyPort,
      daemon != null &&
          (proxy?.matches(daemon.proxyHost, daemon.proxyPort) ?? false),
      _trusted,
      _filter,
      _annotations,
    );
  }

  Object _commandBarSnapshot(LiveCaptureSource? source) {
    return (
      source,
      source?.connected ?? false,
      source?.reconnecting ?? false,
      source?.sessionId,
      source?.sessionLabel,
      source?.stateLabel,
      source?.canControl ?? false,
      source?.sessionBusy ?? false,
      source?.recording ?? false,
      source?.searching ?? false,
      source?.searchLoaded,
      source?.searchTotal,
      source?.rows.length,
      _section == _Section.capture,
    );
  }

  Object _statusBarSnapshot(LiveCaptureSource? source) {
    return (
      source,
      source?.connected ?? false,
      source?.reconnecting ?? false,
      source?.stateLabel,
      source?.droppedEvents,
      source?.rows.length,
      _pauseAutoResumeStatus,
      _pauseAutoResumeError,
    );
  }

  /// Bump only the scoped notifiers whose displayed inputs changed.
  void _syncCaptureNotifiers() {
    final source = _source;
    final list = _listSnapshot(source);
    if (list != _lastListSnapshot) {
      _lastListSnapshot = list;
      _listRevision.value++;
    }
    final commandBar = _commandBarSnapshot(source);
    if (commandBar != _lastCommandBarSnapshot) {
      _lastCommandBarSnapshot = commandBar;
      _commandBarRevision.value++;
    }
    final statusBar = _statusBarSnapshot(source);
    if (statusBar != _lastStatusBarSnapshot) {
      _lastStatusBarSnapshot = statusBar;
      _statusBarRevision.value++;
    }
  }

  void _onSourceChanged() {
    if (!mounted) return;
    final source = _source;
    final connected = source?.connected ?? false;
    final client = source?.client;

    if (!identical(client, _lastApiClient) || connected != _lastApiConnected) {
      _lastApiClient = client;
      _lastApiConnected = connected;
      _api.setClient(client, connected: connected);
      if (_section == _Section.api) unawaited(_api.ensureLoaded());
    }

    _syncBodyExchange();

    if (!connected) {
      if (_orphanCheckConnected != false ||
          !identical(_orphanCheckSource, source)) {
        unawaited(_checkOrphanProxy());
      }
    }
    _orphanCheckSource = source;
    _orphanCheckConnected = connected;

    if (!identical(_pausePollSource, source) ||
        connected != _pausePollConnected) {
      _pausePollSource = source;
      _pausePollConnected = connected;
      _syncPausePolling();
    }

    _syncShellIfChanged();

    if (source?.sessionId != _filterSessionId) {
      _filterSessionId = source?.sessionId;
      _pruneInvalidTags();
    }
    final filtered = _filter.isActive ? _filteredRows : null;
    final count = filtered?.length ?? source?.rows.length ?? 0;
    final grew = count > _lastRowCount;
    _lastRowCount = count;
    // Live row bursts rebuild only the scoped regions they affect.
    _syncCaptureNotifiers();
    _refreshInspectorIfNeeded();
    if (grew && _follow.value && _scroll.hasClients) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!_scroll.hasClients) return;
        _scroll.jumpTo(_scroll.position.maxScrollExtent);
      });
    }
    // A row can stop matching while it is selected (a status arriving for an
    // in-flight exchange, for example). Clear the selection once the frame
    // that hid it has been built.
    if (filtered == null) return;
    final selected = source?.selected ?? -1;
    if (selected >= 0 && !filtered.any((entry) => entry.index == selected)) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        final source = _source;
        if (source == null || source.selected < 0) return;
        if (!_filteredRows.any((entry) => entry.index == source.selected)) {
          unawaited(source.select(-1));
        }
      });
    }
  }

  /// Rebuild the inspector only when its inputs changed. Row bursts leave the
  /// selected exchange untouched, so they no longer rebuild the body viewer.
  void _refreshInspectorIfNeeded() {
    final source = _source;
    final id = source?.selectedId;
    final exchange = source?.selectedExchange;
    final bodyLoading = source?.selectedBodyLoading ?? false;
    final bodyError = source?.selectedBodyError;
    final bodyBytes = source?.selectedBodyBytes;
    final requestLoading = source?.selectedRequestBodyLoading ?? false;
    final requestError = source?.selectedRequestBodyError;
    final requestBytes = source?.selectedRequestBodyBytes;
    final sseRevision = source?.sseRevision ?? 0;
    final sseChanged = sseRevision != _inspectorSseRevision;
    _inspectorSseRevision = sseRevision;
    if (sseChanged &&
        _tab == _InspectorTab.events &&
        id != null &&
        id == _sseExchangeId &&
        source != null) {
      _sseEvents = _mergeSse(_sseEvents, source.liveSseEvents(id));
    }
    final changed =
        id != _inspectorId ||
        !identical(exchange, _inspectorExchange) ||
        bodyLoading != _inspectorBodyLoading ||
        bodyError != _inspectorBodyError ||
        !identical(bodyBytes, _inspectorBodyBytes) ||
        requestLoading != _inspectorRequestBodyLoading ||
        requestError != _inspectorRequestBodyError ||
        !identical(requestBytes, _inspectorRequestBodyBytes) ||
        (sseChanged && _tab == _InspectorTab.events);
    if (!changed) return;
    _inspectorId = id;
    _inspectorExchange = exchange;
    _inspectorBodyLoading = bodyLoading;
    _inspectorBodyError = bodyError;
    _inspectorBodyBytes = bodyBytes;
    _inspectorRequestBodyLoading = requestLoading;
    _inspectorRequestBodyError = requestError;
    _inspectorRequestBodyBytes = requestBytes;
    _inspectorRevision.value++;
  }

  List<IndexedCapture> get _filteredRows {
    final source = _source;
    if (source == null) return const [];
    final cached = _filterCache;
    if (cached != null &&
        identical(_filterCacheSource, source) &&
        _filterCacheRevision == source.revision &&
        _filterCacheSessionId == source.sessionId &&
        identical(_filterCacheAnnotations, _annotations) &&
        _filterCacheFilter == _filter) {
      return cached;
    }
    final result = source.sessionId == null
        ? _filter.applyIndexed(source.rows)
        : _filter.applyIndexed(
            source.rows,
            tagsOf: (row) => _tagsFor(source, row),
          );
    _filterCacheSource = source;
    _filterCacheFilter = _filter;
    _filterCacheRevision = source.revision;
    _filterCacheSessionId = source.sessionId;
    _filterCacheAnnotations = _annotations;
    _filterCache = result;
    return result;
  }

  Iterable<String> _tagsFor(
    LiveCaptureSource source,
    CapturedExchange exchange,
  ) {
    final exact = _annotations[annotationKey(source.sessionId!, exchange.id)];
    if (exact != null || !source.searching) return exact?.tags ?? const [];
    // Daemon search spans sessions and returns no session id, so search
    // results from another session can only be joined by exchange id.
    return _tagsByExchangeId[exchange.id] ?? const [];
  }

  Map<String, List<String>> get _tagsByExchangeId {
    final cached = _tagsByExchangeIdCache;
    if (cached != null &&
        identical(_tagsByExchangeIdAnnotations, _annotations)) {
      return cached;
    }
    final tags = <String, List<String>>{};
    for (final entry in _annotations.entries) {
      final slash = entry.key.lastIndexOf('/');
      final id = slash < 0 ? entry.key : entry.key.substring(slash + 1);
      if (id.isEmpty) continue;
      tags.putIfAbsent(id, () => entry.value.tags);
    }
    _tagsByExchangeIdAnnotations = _annotations;
    _tagsByExchangeIdCache = tags;
    return tags;
  }

  /// Tag chips for the active session, including stored rows not loaded into
  /// the current page. Cached until the session or annotation map changes.
  List<CaptureTagCount> _tagCountsFor(LiveCaptureSource source) {
    final sessionId = source.sessionId;
    if (sessionId == null) return const [];
    final cached = _tagCountCache;
    if (cached != null &&
        _tagCountSessionId == sessionId &&
        identical(_tagCountAnnotations, _annotations)) {
      return cached;
    }
    final prefix = '$sessionId/';
    final counts = captureTagCounts([
      for (final entry in _annotations.entries)
        if (entry.key.startsWith(prefix)) entry.value.tags,
    ]);
    _tagCountSessionId = sessionId;
    _tagCountAnnotations = _annotations;
    _tagCountCache = counts;
    return counts;
  }

  Set<String> _sessionTagKeys(String? sessionId) {
    if (sessionId == null) return const {};
    final prefix = '$sessionId/';
    return {
      for (final entry in _annotations.entries)
        if (entry.key.startsWith(prefix))
          for (final tag in entry.value.tags)
            if (normalizeTag(tag).isNotEmpty) normalizeTag(tag),
    };
  }

  /// Drop selected tags that no longer exist in the active session. Called
  /// after a session switch and after annotations are loaded or edited.
  void _pruneInvalidTags() {
    if (_filter.tags.isEmpty) return;
    final valid = _sessionTagKeys(_source?.sessionId);
    final next = {
      for (final tag in _filter.tags)
        if (valid.contains(normalizeTag(tag))) tag,
    };
    if (next.length != _filter.tags.length) {
      _setFilter(_filter.copyWith(tags: next));
    }
  }

  /// Editing tags can hide the selected row without changing the source or the
  /// filter. Keep the daemon selection honest in that case.
  void _reconcileSelectionWithFilter() {
    final source = _source;
    if (source == null || !_filter.isActive || source.selected < 0) return;
    if (!_filteredRows.any((entry) => entry.index == source.selected)) {
      unawaited(source.select(-1));
    }
  }

  /// Poll the daemon for breakpoints while connected so the rail badge stays
  /// current and a new pause can open the panel on its own. The timer stops on
  /// disconnect and in [dispose].
  void _syncPausePolling() {
    final connected = _source?.connected ?? false;
    if (!connected) {
      _pausePoll?.cancel();
      _pausePoll = null;
      _pausePollBusy = false;
      _pauseRulesBusy = false;
      _pauseRulesByName = const {};
      _pauseConditionsByRule = const {};
      _pauseRulesLoadedAt = null;
      _autoResumedPauseIds.clear();
      _pauseAutoResumeStatus = null;
      _pauseAutoResumeError = null;
      if (_pausedCount != 0 || _paused.isNotEmpty) {
        _paused = const [];
        _pausedCount = 0;
        if (mounted) setState(() {});
        unawaited(_syncShell());
      }
      return;
    }
    if (_pausePoll != null) return;
    _pausePoll = Timer.periodic(_pausePollInterval, (_) {
      unawaited(_refreshPaused());
    });
    unawaited(_refreshPaused());
  }

  Future<void> _refreshPaused() async {
    final source = _source;
    if (!mounted || source == null || !source.connected || _pausePollBusy) {
      return;
    }
    _pausePollBusy = true;
    try {
      final paused = await source.client.listPaused();
      if (!mounted || !identical(source, _source) || !source.connected) {
        return;
      }
      await _handlePaused(paused, source: source);
    } catch (_) {
      // Badge polling is best-effort; the panel reports its own load errors.
    } finally {
      _pausePollBusy = false;
    }
  }

  /// Fetch the current rules + desktop conditions and drop non-matching
  /// desktop pauses before the list reaches the UI.
  Future<void> _handlePaused(
    List<PausedRequest> paused, {
    LiveCaptureSource? source,
  }) async {
    final active = source ?? _source;
    if (active == null || !active.connected) return;
    await _refreshPauseRules(
      source: active,
      force: paused.length != _pausedCount,
    );
    final remaining = await _autoResumeNonMatching(paused, source: active);
    if (!mounted ||
        !identical(active, _source) ||
        !active.connected ||
        remaining == null) {
      return;
    }
    _applyPaused(remaining);
  }

  /// Load rules from the daemon and overlay the desktop-only conditions. When
  /// `getRules` is unavailable the local condition store still drives rules
  /// keyed by name, so a transient RPC failure does not silently disable
  /// conditional breakpoints.
  Future<void> _refreshPauseRules({
    required LiveCaptureSource source,
    required bool force,
  }) async {
    if (_pauseRulesBusy) return;
    final loadedAt = _pauseRulesLoadedAt;
    if (!force &&
        loadedAt != null &&
        DateTime.now().difference(loadedAt) < _pauseRulesTtl) {
      return;
    }
    _pauseRulesBusy = true;
    try {
      final stored = await _pauseConditionStore.load();
      List<CaptureRule> rules = const [];
      try {
        rules = parseRules(await source.client.getRules());
      } catch (_) {
        // Fall back to the local store below.
      }
      final byName = <String, CaptureRule>{};
      final conditionsByName = <String, PauseConditions>{};
      for (final rule in rules) {
        final conditions = stored[pauseConditionKey(rule.name)];
        if (conditions != null && conditions.isNotEmpty) {
          rule.pauseConditions = conditions;
        }
        byName[rule.name] = rule;
        final effective = rule.effectivePauseConditions;
        if (effective.isNotEmpty) {
          conditionsByName[rule.name] = effective.copy();
        }
      }
      if (rules.isEmpty) {
        for (final entry in stored.entries) {
          if (!entry.value.isNotEmpty) continue;
          final rule = CaptureRule(
            name: entry.key,
            pauseConditions: entry.value.copy(),
          );
          byName[entry.key] = rule;
          conditionsByName[entry.key] = rule.pauseConditions!.copy();
        }
      }
      if (!mounted || !identical(source, _source)) return;
      setState(() {
        _pauseRulesByName = byName;
        _pauseConditionsByRule = conditionsByName;
        _pauseRulesLoadedAt = DateTime.now();
      });
    } finally {
      _pauseRulesBusy = false;
    }
  }

  /// Continue pauses whose rule has desktop conditions that do not match.
  /// Returns the pauses that should remain visible, or `null` when the source
  /// changed while resolving.
  Future<List<PausedRequest>?> _autoResumeNonMatching(
    List<PausedRequest> paused, {
    required LiveCaptureSource source,
  }) async {
    final remaining = <PausedRequest>[];
    final resolved = <String>[];
    String? failure;
    for (final request in paused) {
      // A pause the daemon already accepted is skipped if a stale fake or
      // retry still reports it, so auto-resume can never loop.
      if (_autoResumedPauseIds.contains(request.id)) continue;
      final rule = _pauseRulesByName[request.ruleName];
      if (rule == null) {
        // Deleted or renamed rule: keep the pause for the user to decide.
        remaining.add(request);
        continue;
      }
      final result = evaluatePauseConditions(rule, request);
      if (!result.shouldAutoResume) {
        remaining.add(request);
        continue;
      }
      _autoResumedPauseIds.add(request.id);
      try {
        await source.client.resolvePaused(request.id, continueRequest: true);
        resolved.add(request.id);
      } catch (exception) {
        failure =
            'Auto-resume failed for ${request.method} ${request.url}: '
            '$exception';
        remaining.add(request);
      }
    }
    if (!mounted || !identical(source, _source)) return null;
    if (resolved.isNotEmpty) {
      _pauseAutoResumeStatus =
          'Auto-resumed ${resolved.length} pause'
          '${resolved.length == 1 ? '' : 's'} · conditions not met';
      _pauseAutoResumeError = failure;
    } else if (failure != null) {
      _pauseAutoResumeStatus = null;
      _pauseAutoResumeError = failure;
    }
    return remaining;
  }

  /// Remember where the capture list was before another section replaces it.
  void _rememberCaptureScroll() {
    if (_section == _Section.capture && _scroll.hasClients) {
      _captureOffset = _scroll.offset;
    }
  }

  /// Adopt a fresh breakpoint list. A new pause switches the content area to
  /// the Paused section when the user is on Capture; on any other section it
  /// only updates the rail badge. A count that is unchanged never reopens the
  /// page the user left.
  void _applyPaused(List<PausedRequest> paused) {
    if (!mounted) return;
    final count = paused.length;
    final grew = count > _pausedCount;
    // Do not replace the capture view while a modal (sessions/views) is up.
    final canAutoSwitch = !_sessionsOpen && !_viewsOpen;
    final switching = grew && canAutoSwitch && _section == _Section.capture;
    if (switching) {
      _rememberCaptureScroll();
      _searchFocus.unfocus();
    }
    setState(() {
      _paused = paused;
      _pausedCount = count;
      if (switching) _section = _Section.paused;
    });
    unawaited(_syncShell());
  }

  /// Rail selection. Capture state lives on the screen (source, filter,
  /// controllers), so leaving and returning keeps selection/search/filters;
  /// the list offset is saved and restored around the unmount.
  void _selectSection(_Section next) {
    if (next == _section) {
      if (next == _Section.paused) unawaited(_refreshPaused());
      return;
    }
    if (_section == _Section.capture) {
      _rememberCaptureScroll();
      _viewsOpen = false;
    }
    _searchFocus.unfocus();
    setState(() => _section = next);
    switch (next) {
      case _Section.capture:
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted || !_scroll.hasClients) return;
          final max = _scroll.position.maxScrollExtent;
          _scroll.jumpTo(_captureOffset.clamp(0, max));
        });
      case _Section.api:
        unawaited(_api.ensureLoaded());
      case _Section.paused:
        unawaited(_refreshPaused());
      case _Section.system:
        unawaited(_openSystem());
      case _Section.rules:
      case _Section.devices:
      case _Section.settings:
      case _Section.harImport:
        break;
    }
  }

  void _showCapture() => _selectSection(_Section.capture);

  // ---------------------------------------------------------------------------
  // Command palette, shortcut reference and their shortcuts.
  // ---------------------------------------------------------------------------

  /// ⌘1…⌘8 map to the rail sections (plus HAR import, which has no rail icon
  /// but is a real destination in the Sessions group).
  static final Map<LogicalKeyboardKey, _Section> _sectionShortcuts = {
    LogicalKeyboardKey.digit1: _Section.capture,
    LogicalKeyboardKey.digit2: _Section.rules,
    LogicalKeyboardKey.digit3: _Section.paused,
    LogicalKeyboardKey.digit4: _Section.system,
    LogicalKeyboardKey.digit5: _Section.devices,
    LogicalKeyboardKey.digit6: _Section.settings,
    LogicalKeyboardKey.digit7: _Section.harImport,
    LogicalKeyboardKey.digit8: _Section.api,
  };

  static const List<(String, String)> _shortcutReference = [
    ('⌘K', 'Open the command palette'),
    (
      '⌘1 … ⌘8',
      'Capture, Rules, Paused, System, Devices, Settings, Import HAR, API',
    ),
    ('⌘F', 'Focus the capture search'),
    ('↑ / ↓', 'Previous / next capture row'),
    ('j / k', 'Previous / next capture row (list focus)'),
    ('Tab / ⇧Tab', 'Move keyboard focus'),
    ('↵ / Space', 'Activate the focused control'),
    ('Esc', 'Close the palette, panel or search'),
    ('?', 'Show this shortcut reference'),
  ];

  bool get _paletteOverlayOpen => _paletteOpen || _helpOpen;

  void _togglePalette() {
    if (_paletteOpen) {
      _closePalette();
    } else {
      _openPalette();
    }
  }

  /// Open the palette on the app Overlay. The portal is also shown when it is
  /// detached (tests without an Overlay), where the screen Stack renders the
  /// same panel instead.
  void _openPalette() {
    if (_paletteOverlayOpen) return;
    _closeViews();
    _palettePortal.show();
    setState(() => _paletteOpen = true);
  }

  void _closePalette() {
    if (!_paletteOpen) return;
    _palettePortal.hide();
    setState(() => _paletteOpen = false);
    // Return focus to the screen so arrows/search shortcuts work again. An
    // action invoked from the palette may request focus afterwards (Focus
    // search), which then wins.
    _screenScope.requestFocus();
  }

  void _openHelp() {
    if (_paletteOverlayOpen) return;
    _palettePortal.show();
    setState(() => _helpOpen = true);
  }

  void _closeHelp() {
    if (!_helpOpen) return;
    _palettePortal.hide();
    setState(() => _helpOpen = false);
    _screenScope.requestFocus();
  }

  /// Prefill reflection from a selected gRPC exchange's authority.
  static String? _grpcTarget(CapturedExchange? exchange) {
    if (exchange == null) return null;
    final headers = {
      for (final entry in exchange.requestHeaders.entries)
        entry.key.toLowerCase(): entry.value,
    };
    final contentType = headers['content-type']?.toLowerCase();
    if (contentType == null || !contentType.contains('grpc')) return null;
    final authority = headers[':authority'] ?? headers['host'] ?? exchange.host;
    if (authority.isEmpty) return null;
    final uri = Uri.tryParse('grpc://$authority');
    if (uri != null && uri.hasPort) return authority;
    final host = authority.startsWith('[')
        ? authority
        : authority.contains(':')
        ? '[$authority]'
        : authority;
    final defaultPort = exchange.scheme == 'https' ? 443 : 80;
    return '$host:$defaultPort';
  }

  /// Every entry is a real action on this screen; nothing is listed as a
  /// placeholder. Actions that need the daemon or a macOS service report
  /// themselves disabled instead of failing after the palette closes.
  List<PaletteAction> _paletteActions() {
    final source = _source;
    final daemon = source?.daemon;
    final service = _service;
    final proxyOn =
        daemon != null &&
        (_proxy?.matches(daemon.proxyHost, daemon.proxyPort) ?? false);
    final caPath = daemon?.caPath;
    final trusted = _trusted ?? false;
    final connected = source?.connected ?? false;
    final canControl = source?.canControl ?? false;
    final recording = source?.recording ?? false;
    final searchActive =
        (source?.searching ?? false) ||
        _searchController.text.trim().isNotEmpty;
    final mode = _appearance.mode;
    final onCapture = _section == _Section.capture;
    final reflectionTarget =
        _grpcTarget(source?.selectedExchange) ??
        ProtoSchemaStore.instance.target;
    final selectedHost = source?.selectedExchange?.host ?? '';

    return [
      PaletteAction(
        id: 'section-capture',
        label: 'Go to Capture',
        group: 'Capture',
        shortcut: '⌘1',
        icon: HtkIcon.globe,
        onInvoke: () => _selectSection(_Section.capture),
      ),
      PaletteAction(
        id: 'focus-search',
        label: 'Focus search',
        group: 'Capture',
        shortcut: '⌘F',
        icon: HtkIcon.search,
        enabled: onCapture,
        onInvoke: _focusSearch,
      ),
      PaletteAction(
        id: 'clear-search',
        label: 'Clear search',
        group: 'Capture',
        icon: HtkIcon.close,
        enabled: searchActive,
        onInvoke: () => unawaited(_clearSearch()),
      ),
      PaletteAction(
        id: 'clear-tag-filters',
        label: 'Clear tag filters',
        group: 'Capture',
        icon: HtkIcon.filter,
        enabled: _filter.tags.isNotEmpty,
        onInvoke: _clearTagFilters,
      ),
      PaletteAction(
        id: 'toggle-follow',
        label: _follow.value ? 'Turn off Follow' : 'Turn on Follow',
        group: 'Capture',
        enabled: onCapture,
        onInvoke: _toggleFollow,
      ),
      PaletteAction(
        id: 'section-api',
        label: 'Go to API',
        group: 'API',
        shortcut: '⌘8',
        icon: HtkIcon.send,
        onInvoke: () => _selectSection(_Section.api),
      ),
      PaletteAction(
        id: 'api-new-request',
        label: 'New API request',
        group: 'API',
        icon: HtkIcon.send,
        enabled: source?.connected == true,
        onInvoke: () {
          _selectSection(_Section.api);
          unawaited(_api.addRequest());
        },
      ),
      PaletteAction(
        id: 'api-open-history',
        label: 'API request history',
        group: 'API',
        icon: HtkIcon.replay,
        enabled: source?.connected == true,
        onInvoke: () {
          _selectSection(_Section.api);
          unawaited(_api.loadHistory());
        },
      ),
      PaletteAction(
        id: 'cookie-jar',
        label: selectedHost.isEmpty
            ? 'Cookie jar'
            : 'Cookie jar for $selectedHost',
        group: 'Session',
        icon: HtkIcon.globe,
        onInvoke: _openCookieJar,
      ),
      PaletteAction(
        id: 'section-rules',
        label: 'Go to Rules',
        group: 'Rules',
        shortcut: '⌘2',
        icon: HtkIcon.rules,
        onInvoke: () => _selectSection(_Section.rules),
      ),
      PaletteAction(
        id: 'section-paused',
        label: 'Go to Paused exchanges',
        group: 'Paused',
        shortcut: '⌘3',
        icon: HtkIcon.pause,
        onInvoke: () => _selectSection(_Section.paused),
      ),
      PaletteAction(
        id: 'toggle-capture',
        label: recording ? 'Pause capture' : 'Resume capture',
        group: 'Paused',
        icon: recording ? HtkIcon.pause : HtkIcon.play,
        enabled: canControl,
        onInvoke: () =>
            unawaited((recording ? source!.pause() : source!.resume())),
      ),
      PaletteAction(
        id: 'section-system',
        label: 'Go to System setup',
        group: 'System',
        shortcut: '⌘4',
        icon: HtkIcon.certificate,
        onInvoke: () => unawaited(_openSystem()),
      ),
      PaletteAction(
        id: 'open-setup',
        label: 'Open setup',
        group: 'System',
        icon: HtkIcon.settings,
        onInvoke: () => unawaited(_openSystem()),
      ),
      PaletteAction(
        id: 'toggle-proxy',
        label: proxyOn ? 'Turn off system proxy' : 'Turn on system proxy',
        group: 'System',
        icon: HtkIcon.globe,
        enabled: service != null && daemon != null && !_setupBusy,
        onInvoke: () => unawaited(_toggleProxy()),
      ),
      PaletteAction(
        id: 'toggle-trust',
        label: trusted ? 'Remove CA trust' : 'Trust CA',
        group: 'System',
        icon: HtkIcon.certificate,
        enabled: caPath != null && !_setupBusy,
        onInvoke: () => unawaited(_toggleTrust()),
      ),
      PaletteAction(
        id: 'retry-connection',
        label: 'Retry connection',
        group: 'System',
        icon: HtkIcon.replay,
        enabled: !_connecting && !_startingDaemon,
        onInvoke: () => unawaited(_retry()),
      ),
      PaletteAction(
        id: 'restart-daemon',
        label: 'Restart daemon',
        group: 'System',
        icon: HtkIcon.replay,
        enabled: !_restartingDaemon && !_startingDaemon && !_connecting,
        onInvoke: () => unawaited(_restartDaemon()),
      ),
      PaletteAction(
        id: 'section-devices',
        label: 'Go to Devices',
        group: 'Devices',
        shortcut: '⌘5',
        icon: HtkIcon.device,
        onInvoke: () => _selectSection(_Section.devices),
      ),
      PaletteAction(
        id: 'pair-phone',
        label: 'Pair a phone',
        group: 'Devices',
        icon: HtkIcon.device,
        enabled: connected,
        onInvoke: () {
          _selectSection(_Section.devices);
          WidgetsBinding.instance.addPostFrameCallback((_) {
            _devicesKey.currentState?.requestPairing();
          });
        },
      ),
      PaletteAction(
        id: 'section-settings',
        label: 'Go to Settings',
        group: 'Settings',
        shortcut: '⌘6',
        icon: HtkIcon.settings,
        onInvoke: () => _selectSection(_Section.settings),
      ),
      PaletteAction(
        id: 'plugins-settings',
        label: 'Manage plugins',
        group: 'Plugins',
        icon: HtkIcon.rules,
        onInvoke: () => _selectSection(_Section.settings),
      ),
      PaletteAction(
        id: 'plugins-run',
        label: 'Run plugin on selected exchange',
        group: 'Plugins',
        icon: HtkIcon.play,
        enabled: source?.selectedExchange != null,
        onInvoke: () => unawaited(_openRunPlugin()),
      ),
      PaletteAction(
        id: 'plugins-view',
        label: 'View with plugin on selected exchange',
        group: 'Plugins',
        icon: HtkIcon.search,
        enabled: source?.selectedExchange != null,
        onInvoke: () => unawaited(_openViewPlugin()),
      ),
      PaletteAction(
        id: 'plugins-export',
        label: 'Export with plugin on selected exchange',
        group: 'Plugins',
        icon: HtkIcon.download,
        enabled: source?.selectedExchange != null,
        onInvoke: () => unawaited(_openExportPlugin()),
      ),
      PaletteAction(
        id: 'open-sessions',
        label: 'Open sessions',
        group: 'Sessions',
        enabled: connected,
        onInvoke: () => unawaited(_openSessions()),
      ),
      PaletteAction(
        id: 'share-report',
        label: 'Share request report',
        group: 'Capture',
        icon: HtkIcon.certificate,
        enabled: source?.selectedExchange != null,
        onInvoke: () => unawaited(_openShareReport()),
      ),
      PaletteAction(
        id: 'explain-exchange',
        label: 'Explain selected exchange',
        group: 'Capture',
        icon: HtkIcon.search,
        enabled: source?.selectedExchange != null,
        onInvoke: _openExplainer,
      ),
      PaletteAction(
        id: 'copy-as',
        label: 'Copy request as code',
        group: 'Capture',
        icon: HtkIcon.copy,
        enabled: source?.selectedExchange != null,
        onInvoke: () => unawaited(_openCopyAs()),
      ),
      PaletteAction(
        id: 'compare-response',
        label: 'Compare with previous response',
        group: 'Capture',
        icon: HtkIcon.rules,
        enabled:
            source?.selectedExchange != null &&
            source?.previousComparableTo(source.selectedExchange!) != null,
        onInvoke: () => unawaited(_openResponseDiff()),
      ),
      PaletteAction(
        id: 'validate-contract',
        label: 'Validate against OpenAPI contract',
        group: 'Capture',
        icon: HtkIcon.certificate,
        enabled: source?.selectedExchange != null,
        onInvoke: _openContractDialog,
      ),
      PaletteAction(
        id: 'import-proto-schema',
        label: 'gRPC schema (import or reflection)',
        group: 'Capture',
        icon: HtkIcon.download,
        enabled: true,
        onInvoke: () => unawaited(
          showProtoSchemaDialog(
            context,
            initialSource: ProtoSchemaStore.instance.source,
            initialTarget: reflectionTarget,
          ),
        ),
      ),
      PaletteAction(
        id: 'mock-response',
        label: 'Mock selected response',
        group: 'Capture',
        icon: HtkIcon.rules,
        enabled: source?.selectedExchange != null && connected,
        onInvoke: () => unawaited(_mockSelectedResponse()),
      ),
      PaletteAction(
        id: 'open-mocks',
        label: 'Open mocks',
        group: 'Sessions',
        icon: HtkIcon.rules,
        enabled: connected,
        onInvoke: () => unawaited(_openMocks()),
      ),
      PaletteAction(
        id: 'session-new',
        label: 'New session',
        group: 'Sessions',
        icon: HtkIcon.play,
        enabled: connected && !(source?.sessionBusy ?? false),
        onInvoke: _requestNewSession,
      ),
      PaletteAction(
        id: 'session-stop',
        label: 'Stop session',
        group: 'Sessions',
        icon: HtkIcon.close,
        enabled: canControl && !(source?.sessionBusy ?? false),
        onInvoke: () => unawaited(_stopSession()),
      ),
      PaletteAction(
        id: 'import-har',
        label: 'Import HAR',
        group: 'Sessions',
        shortcut: '⌘7',
        enabled: connected,
        onInvoke: () {
          setState(() {
            _harInitialSource = null;
            _harAutoImport = false;
          });
          _selectSection(_Section.harImport);
        },
      ),
      PaletteAction(
        id: 'import-har-clipboard',
        label: 'Import HAR from clipboard',
        group: 'Sessions',
        icon: HtkIcon.download,
        enabled: connected,
        onInvoke: () => unawaited(_importHarFromClipboard()),
      ),
      PaletteAction(
        id: 'theme-system',
        label: 'Follow system appearance',
        group: 'Appearance',
        icon: HtkIcon.contrast,
        enabled: mode != AppThemeMode.system,
        onInvoke: () => unawaited(_appearance.setMode(AppThemeMode.system)),
      ),
      PaletteAction(
        id: 'theme-dark',
        label: 'Switch to dark theme',
        group: 'Appearance',
        icon: HtkIcon.contrast,
        enabled: mode != AppThemeMode.dark,
        onInvoke: () => unawaited(_appearance.setMode(AppThemeMode.dark)),
      ),
      PaletteAction(
        id: 'theme-light',
        label: 'Switch to light theme',
        group: 'Appearance',
        icon: HtkIcon.contrast,
        enabled: mode != AppThemeMode.light,
        onInvoke: () => unawaited(_appearance.setMode(AppThemeMode.light)),
      ),
      PaletteAction(
        id: 'shortcuts-help',
        label: 'Keyboard shortcuts',
        group: 'Help',
        shortcut: '?',
        onInvoke: _openHelp,
      ),
    ];
  }

  /// Read a HAR copied from Chrome DevTools (Copy all as HAR) and open the
  /// import page prefilled, importing immediately when the clipboard is text.
  Future<void> _importHarFromClipboard() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    final text = data?.text?.trim() ?? '';
    if (!mounted) return;
    _rememberCaptureScroll();
    setState(() {
      _harInitialSource = text;
      _harAutoImport = text.isNotEmpty;
      _section = _Section.harImport;
    });
  }

  Future<void> _selectImportedSession(
    LiveCaptureSource source,
    String sessionId,
  ) async {
    try {
      await source.refreshSessions();
      await source.selectSession(sessionId);
    } catch (exception) {
      if (!mounted) return;
      setState(() => _error = '$exception');
    }
  }

  /// Open the System page (formerly the setup modal) and refresh its status.
  Future<void> _openSystem() async {
    _rememberCaptureScroll();
    setState(() {
      _section = _Section.system;
      _setupBusy = true;
      _setupError = null;
    });
    await _refreshSystem();
  }

  Future<void> _loadViews() async {
    final views = await _viewsStore.load();
    if (!mounted) return;
    setState(() => _views = views);
  }

  /// Replace the client-side filter and keep the daemon selection honest.
  /// While a daemon search is active the new dimensions are forwarded and the
  /// search restarts from page 0, so paging covers the whole store.
  void _setFilter(CaptureFilter next) {
    if (next == _filter) return;
    setState(() => _filter = next);
    final source = _source;
    if (source?.searching == true && _searchController.text.trim().isNotEmpty) {
      unawaited(source!.search(_searchController.text, filter: next));
    }
    if (!next.isActive) {
      _lastRowCount = _source?.rows.length ?? 0;
      if (_follow.value && _scroll.hasClients) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && _scroll.hasClients) {
            _scroll.jumpTo(_scroll.position.maxScrollExtent);
          }
        });
      }
      return;
    }
    final visible = _filteredRows;
    _lastRowCount = visible.length;
    final selected = _source?.selected ?? -1;
    if (selected >= 0 && !visible.any((entry) => entry.index == selected)) {
      unawaited(_source?.select(-1) ?? Future<void>.value());
    }
    if (_follow.value && _scroll.hasClients) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _scroll.hasClients) {
          _scroll.jumpTo(_scroll.position.maxScrollExtent);
        }
      });
    }
  }

  void _clearFilters() {
    _hostFilterController.clear();
    _setFilter(const CaptureFilter());
  }

  /// Clear only the tag dimension, keeping method/status/host and search.
  void _clearTagFilters() {
    if (_filter.tags.isEmpty) return;
    _setFilter(_filter.clearTags());
  }

  void _openViews() {
    setState(() {
      _viewsOpen = true;
      _viewsError = null;
    });
  }

  void _closeViews() {
    if (!_viewsOpen) return;
    setState(() => _viewsOpen = false);
  }

  Future<void> _saveView(String rawName) async {
    final name = rawName.trim();
    if (name.isEmpty) return;
    final next = [
      for (final view in _views)
        if (view.name != name) view,
      SavedView(name: name, filter: _filter),
    ];
    setState(() {
      _views = next;
      _viewsError = null;
      _viewNameController.clear();
    });
    final saved = await _viewsStore.save(next);
    if (!mounted) return;
    if (!saved) {
      setState(() => _viewsError = 'Could not write ${_viewsStore.path}');
    }
  }

  Future<void> _deleteView(SavedView view) async {
    final next = [
      for (final candidate in _views)
        if (candidate.name != view.name) candidate,
    ];
    setState(() {
      _views = next;
      _viewsError = null;
    });
    final saved = await _viewsStore.save(next);
    if (!mounted) return;
    if (!saved) {
      setState(() => _viewsError = 'Could not write ${_viewsStore.path}');
    }
  }

  void _applyView(SavedView view) {
    _hostFilterController.text = view.filter.host;
    // A view may have been saved in another session. Keep only tags that
    // exist here so the chip strip and the active filter stay consistent.
    final valid = _sessionTagKeys(_source?.sessionId);
    final tags = {
      for (final tag in view.filter.tags)
        if (valid.contains(normalizeTag(tag))) tag,
    };
    setState(() => _viewsOpen = false);
    _setFilter(view.filter.copyWith(tags: tags));
  }

  Future<void> _retry() async {
    setState(() {
      _connecting = true;
      _error = null;
    });
    await _connect();
  }

  Future<void> _startDaemon() async {
    if (_startingDaemon) return;
    setState(() {
      _startingDaemon = true;
      _error = null;
    });
    final started = widget.startDaemon != null
        ? await widget.startDaemon!()
        : await _supervisor.ensureRunning().then(
            (result) => DaemonLaunchResult(
              started: result.started,
              message: result.message,
            ),
          );
    if (!mounted) return;
    setState(() {
      _startingDaemon = false;
      if (!started.started) _error = started.message;
    });
    if (started.started) {
      await _retry();
    }
  }

  /// Stop an owned daemon, start a fresh one and reconnect. External daemons
  /// are never signalled; the supervisor result carries that message.
  Future<void> _restartDaemon() async {
    if (_restartingDaemon) return;
    setState(() {
      _restartingDaemon = true;
      _restartStatus = null;
      _restartError = null;
      _setupError = null;
    });
    final DaemonRestartResult result;
    try {
      result = await _supervisor.restart();
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _restartingDaemon = false;
        _restartError = 'Could not restart the daemon: $exception';
        _restartStatus = _restartError;
      });
      return;
    }
    if (!mounted) return;
    setState(() {
      _restartingDaemon = false;
      _restartStatus = result.message;
      // An external daemon is a clear refusal, not a failure: keep the notice
      // neutral and reserve the danger color for real restart errors.
      _restartError = result.restarted || result.external
          ? null
          : result.message;
    });
    if (!result.restarted) return;
    _supervisorRetried = false;
    unawaited(_loadDaemonVersion());
    await _retry();
  }

  /// Everything the Diagnostics block reports. Reads the settings document and
  /// log tails lazily when the user copies or exports.
  Future<DiagnosticsReport> _buildDiagnosticsReport() async {
    final source = _source;
    final daemon = source?.daemon;
    final supervisor = _supervisor;
    final home = userHomeDirectory;

    String? settingsJson;
    String? settingsError;
    if (source?.connected == true) {
      try {
        settingsJson = await source!.client.getSettings();
      } catch (exception) {
        settingsError = '$exception';
      }
    } else {
      settingsError = 'not connected to the daemon';
    }

    final ownership = supervisor.ownership;
    final state = switch (ownership) {
      DaemonOwnership.owned => 'Managed by HTK (pid ${supervisor.pid ?? '?'})',
      DaemonOwnership.external => 'External (started outside HTK)',
      DaemonOwnership.none => switch (supervisor.phase) {
        DaemonSupervisorPhase.starting => 'Starting',
        DaemonSupervisorPhase.failed => 'Failed',
        DaemonSupervisorPhase.stopped => 'Stopped',
        _ => 'Not running',
      },
    };
    final storePath = daemon?.storePath.isNotEmpty == true
        ? daemon!.storePath
        : home == null || home.isEmpty
        ? 'unknown'
        : '$home/.htk/store';

    return DiagnosticsReport(
      generatedAt: DateTime.now(),
      appVersion: htkAppVersion,
      appBuild: htkAppBuildNumber,
      daemonVersion: _daemonVersion,
      daemonState: state,
      daemonPid: supervisor.pid,
      connected: source?.connected ?? false,
      reconnecting: source?.reconnecting ?? false,
      recording: source?.recording ?? false,
      sessionId: source?.activeSessionId ?? source?.sessionId,
      sessionCount: source?.sessions.length ?? 0,
      rowCount: source?.rows.length ?? 0,
      pausedCount: _pausedCount,
      droppedEvents: source?.droppedEvents ?? 0,
      grpcEndpoint:
          '${supervisor.host ?? '127.0.0.1'}:${supervisor.port ?? 8090}',
      proxyEndpoint: daemon == null
          ? null
          : '${daemon.proxyHost}:${daemon.proxyPort}',
      h3Endpoint: daemon?.h3Address,
      paths: {
        'App log': widget.appLogPath ?? defaultAppLogPath,
        'Daemon log': supervisor.logPath,
        'Store': storePath,
        'CA certificate': daemon == null || daemon.caPath.isEmpty
            ? 'not reported'
            : daemon.caPath,
        'Saved views': _viewsStore.path,
      },
      settingsJson: settingsJson,
      settingsError: settingsError,
      appLogPath: widget.appLogPath ?? defaultAppLogPath,
      daemonLogPath: supervisor.logPath,
      home: home,
    );
  }

  @override
  void dispose() {
    _searchDebounce?.cancel();
    _pausePoll?.cancel();
    _searchController.dispose();
    _jumpController.dispose();
    _hostFilterController.dispose();
    _hostFilterFocus.dispose();
    _viewNameController.dispose();
    _lifecycle.dispose();
    _shell.onAction = null;
    _appearance.removeListener(_syncNativeAppearance);
    _supervisor.removeListener(_onSupervisorChanged);
    if (_ownsSupervisor) _supervisor.dispose();
    _headerDraft?.dispose();
    unawaited(_pluginRunner?.dispose() ?? Future<void>.value());
    _pluginRunner = null;
    unawaited(_pluginViewRunner?.dispose() ?? Future<void>.value());
    _pluginViewRunner = null;
    unawaited(_pluginExportRunner?.dispose() ?? Future<void>.value());
    _pluginExportRunner = null;
    _api.dispose();
    _source?.removeListener(_onSourceChanged);
    _source?.dispose();
    _scroll.removeListener(_onScrollChanged);
    _scroll.dispose();
    _searchFocus.dispose();
    _screenScope.dispose();
    _listRevision.dispose();
    _commandBarRevision.dispose();
    _statusBarRevision.dispose();
    _inspectorRevision.dispose();
    _follow.dispose();
    if (_ownsAppearance) _appearance.dispose();
    super.dispose();
  }

  void _onSearchChanged(String value) {
    _searchDebounce?.cancel();
    _searchDebounce = Timer(const Duration(milliseconds: 250), () {
      unawaited(
        _source?.search(value, filter: _filter) ?? Future<void>.value(),
      );
    });
  }

  void _submitSearch(String value) {
    _searchDebounce?.cancel();
    unawaited(_source?.search(value, filter: _filter) ?? Future<void>.value());
  }

  Future<void> _clearSearch() async {
    _searchDebounce?.cancel();
    _searchController.clear();
    await _source?.clearSearch();
  }

  /// Escape in the search field: clear the query and hand focus back to the
  /// screen so arrows and Cmd/Ctrl+F keep working. Focus moves first so it
  /// does not wait on the daemon round trip behind [clearSearch].
  void _cancelSearch() {
    // Unfocusing the field promotes the screen scope back to primary focus.
    _searchFocus.unfocus();
    unawaited(_clearSearch());
  }

  void _focusSearch() {
    _searchFocus.requestFocus();
    // Select the existing query so typing replaces it.
    final text = _searchController.text;
    _searchController.selection = TextSelection(
      baseOffset: 0,
      extentOffset: text.length,
    );
  }

  /// Whether a text field (search, header editor, Monaco is separate) owns the
  /// arrow keys right now. Text editing must win over row selection.
  bool _editableHasFocus() {
    if (_searchFocus.hasFocus) return true;
    final primary = FocusManager.instance.primaryFocus;
    if (primary == null) return false;
    return primary.context?.findAncestorWidgetOfExactType<EditableText>() !=
        null;
  }

  KeyEventResult _handleKeyEvent(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent && event is! KeyRepeatEvent) {
      return KeyEventResult.ignored;
    }

    // The palette and the shortcut reference own every key while they are up.
    // In the Overlay their focus lives outside this scope; the inline fallback
    // still reaches here, so both paths stay consistent.
    if (_paletteOverlayOpen) return KeyEventResult.ignored;

    final key = event.logicalKey;
    final keyboard = HardwareKeyboard.instance;
    final command =
        (keyboard.isMetaPressed || keyboard.isControlPressed) &&
        !keyboard.isAltPressed &&
        !keyboard.isShiftPressed;
    final plain =
        !keyboard.isMetaPressed &&
        !keyboard.isControlPressed &&
        !keyboard.isAltPressed &&
        !keyboard.isShiftPressed;

    // Cmd/Ctrl+K opens the command palette; the palette itself handles the
    // same chord to close when it owns focus.
    if (command && key == LogicalKeyboardKey.keyK) {
      if (_sessionsOpen || _viewsOpen) return KeyEventResult.ignored;
      _togglePalette();
      return KeyEventResult.handled;
    }

    // Cmd/Ctrl+1…7 select the rail sections (and HAR import).
    if (command) {
      final section = _sectionShortcuts[key];
      if (section != null) {
        if (_sessionsOpen || _viewsOpen) return KeyEventResult.ignored;
        _selectSection(section);
        return KeyEventResult.handled;
      }
    }

    // Cmd+F (macOS) / Ctrl+F focuses search, in Capture only.
    if (key == LogicalKeyboardKey.keyF && command) {
      if (_section != _Section.capture || _sessionsOpen || _viewsOpen) {
        return KeyEventResult.ignored;
      }
      _focusSearch();
      return KeyEventResult.handled;
    }

    // `?` opens the shortcut reference, unless a text field is typing.
    final question =
        (key == LogicalKeyboardKey.question) ||
        (key == LogicalKeyboardKey.slash && keyboard.isShiftPressed);
    if (question &&
        !keyboard.isMetaPressed &&
        !keyboard.isControlPressed &&
        !keyboard.isAltPressed &&
        !_editableHasFocus() &&
        !_sessionsOpen &&
        !_viewsOpen) {
      _openHelp();
      return KeyEventResult.handled;
    }

    // Escape closes the saved-views panel before search owns it.
    if (key == LogicalKeyboardKey.escape && _viewsOpen) {
      _closeViews();
      return KeyEventResult.handled;
    }

    // Escape clears search even if the field's own handler missed it.
    if (key == LogicalKeyboardKey.escape && _searchFocus.hasFocus) {
      _cancelSearch();
      return KeyEventResult.handled;
    }

    if (key == LogicalKeyboardKey.arrowDown ||
        key == LogicalKeyboardKey.arrowUp) {
      if (_section != _Section.capture) return KeyEventResult.ignored;
      if (_editableHasFocus()) return KeyEventResult.ignored;
      if (_sessionsOpen || _viewsOpen) {
        return KeyEventResult.ignored;
      }
      _stepRowSelection(key == LogicalKeyboardKey.arrowDown ? 1 : -1);
      return KeyEventResult.handled;
    }

    // j/k mirror Up/Down when the capture list owns the keyboard. Editable
    // fields keep their letters.
    if ((key == LogicalKeyboardKey.keyJ || key == LogicalKeyboardKey.keyK) &&
        plain) {
      if (_section != _Section.capture) return KeyEventResult.ignored;
      if (_editableHasFocus()) return KeyEventResult.ignored;
      if (_sessionsOpen || _viewsOpen) {
        return KeyEventResult.ignored;
      }
      _stepRowSelection(key == LogicalKeyboardKey.keyJ ? 1 : -1);
      return KeyEventResult.handled;
    }

    return KeyEventResult.ignored;
  }

  /// Step the capture selection by [delta], clamped, across the active
  /// filter projection. Shared by Up/Down and j/k.
  void _stepRowSelection(int delta) {
    final rows = _source?.rows ?? const [];
    if (rows.isEmpty) return;
    if (!_filter.isActive) {
      _moveSelection(
        steppedSelection(
          current: _source?.selected ?? -1,
          delta: delta,
          count: rows.length,
        ),
      );
      return;
    }
    final visible = _filteredRows;
    if (visible.isEmpty) return;
    final current = visible.indexWhere(
      (entry) => entry.index == (_source?.selected ?? -1),
    );
    final next = current < 0
        ? (delta > 0 ? 0 : visible.length - 1)
        : (current + delta).clamp(0, visible.length - 1);
    _moveSelection(visible[next].index);
  }

  void _moveSelection(int index) {
    if (index < 0 || index == _source?.selected) return;
    unawaited(_selectRow(index));
    _revealRow(index);
  }

  /// Scroll the list just enough to keep the row at [sourceIndex] visible.
  void _revealRow(int sourceIndex) {
    final position = _filter.isActive
        ? _filteredRows.indexWhere((entry) => entry.index == sourceIndex)
        : sourceIndex;
    if (position < 0) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) return;
      final top = position * HtkSize.row;
      final bottom = top + HtkSize.row;
      final scrollPosition = _scroll.position;
      if (top < scrollPosition.pixels) {
        _scroll.jumpTo(top);
      } else if (bottom >
          scrollPosition.pixels + scrollPosition.viewportDimension) {
        _scroll.jumpTo(bottom - scrollPosition.viewportDimension);
      }
    });
  }

  /// Follow turns off as soon as the list is scrolled away from the bottom and
  /// on again when it reaches the bottom. A manual toggle only sets the flag;
  /// it is never overwritten until the next actual scroll.
  void _onScrollChanged() {
    if (!_scroll.hasClients) return;
    if (_sessionsOpen || _viewsOpen) return;
    final atBottom = _scroll.position.extentAfter <= _followThreshold;
    if (atBottom == _follow.value) return;
    _follow.value = atBottom;
  }

  void _toggleFollow() {
    final follow = !_follow.value;
    _follow.value = follow;
    // Turning follow on is an explicit "jump to live"; turning it off leaves
    // the viewport exactly where the user is.
    if (follow && _scroll.hasClients) {
      _scroll.jumpTo(_scroll.position.maxScrollExtent);
    }
  }

  void _notifyInspector() {
    if (!mounted) return;
    _inspectorRevision.value++;
  }

  bool _resetInspectorForRowSelection() {
    var changed = false;
    if (_replayStatus != null) {
      _replayStatus = null;
      changed = true;
    }
    if (_frames.isNotEmpty) {
      _frames = const [];
      changed = true;
    }
    if (_framesError != null) {
      _framesError = null;
      changed = true;
    }
    if (_framesLive) {
      _framesLive = false;
      changed = true;
    }
    if (_sseEvents.isNotEmpty) {
      _sseEvents = const [];
      changed = true;
    }
    if (_sseError != null) {
      _sseError = null;
      changed = true;
    }
    if (_sseLoading) {
      _sseLoading = false;
      changed = true;
    }
    if (_sseTotal != 0) {
      _sseTotal = 0;
      changed = true;
    }
    if (_tab == _InspectorTab.frames || _tab == _InspectorTab.events) {
      _tab = _InspectorTab.body;
      changed = true;
    }
    return changed;
  }

  Future<void> _selectRow(int index) async {
    if (index != _source?.selected) {
      // Header edits are scoped to one exchange; switching rows drops them
      // silently (the captured headers are never mutated).
      _retireHeaderDraft(_headerDraft);
      _headerDraft = null;
    }
    final resetChanged = _resetInspectorForRowSelection();
    final inspectorBeforeSelect = _inspectorRevision.value;
    // select() notifies synchronously, refreshing the inspector when the
    // selected exchange changes. If nothing in the source changed (same row),
    // still repaint the cleared inspector-local state.
    final selection = _source?.select(index);
    if (resetChanged && _inspectorRevision.value == inspectorBeforeSelect) {
      _notifyInspector();
    }
    await selection;
  }

  static bool _isHttp2(CapturedExchange exchange) {
    final protocol = exchange.protocol.toLowerCase();
    return protocol == 'h2' || protocol.startsWith('http/2');
  }

  static bool _isHttp3(CapturedExchange exchange) {
    final protocol = exchange.protocol.toLowerCase();
    return protocol == 'h3' || protocol.startsWith('http/3');
  }

  static bool _isWebSocket(CapturedExchange exchange) =>
      exchange.status == 101 ||
      exchange.responseHeaders['upgrade']?.toLowerCase() == 'websocket';

  static bool _isEventStream(CapturedExchange exchange) {
    final contentType = exchange.responseHeaders['content-type'];
    if (contentType == null) return false;
    final media = contentType.split(';').first.trim().toLowerCase();
    return media == 'text/event-stream';
  }

  void _selectTab(_InspectorTab tab, CapturedExchange exchange) {
    if (_tab != tab) {
      _tab = tab;
      _notifyInspector();
    }
    if (tab == _InspectorTab.frames) {
      unawaited(_loadFrames());
    } else if (tab == _InspectorTab.events) {
      unawaited(_loadSse());
    }
  }

  /// Keep the Body tab scoped to the selected exchange. The source notifies
  /// before/while rows change, so comparing ids here catches taps, live
  /// selection changes and session switches without rebuilding during build.
  void _syncBodyExchange() {
    final id = _source?.selectedId;
    if (id != _sseExchangeId) {
      _sseExchangeId = id;
      _sseEvents = const [];
      _sseError = null;
      _sseLoading = false;
      _sseTotal = 0;
    }
    if (id == _bodyExchangeId) return;
    _bodyExchangeId = id;
    _bodySide = _BodySide.response;
    _bodyMode = _BodyMode.view;
    _bodyEditFor = null;
    _requestBodyLoadFor = null;
  }

  void _selectBodySide(LiveCaptureSource source, _BodySide side) {
    if (_bodySide == side) return;
    _bodySide = side;
    _notifyInspector();
    if (side == _BodySide.request) _ensureRequestBody(source);
  }

  /// Fetch the request body once per selected exchange. Retry passes
  /// [force] so an earlier failed fetch can run again.
  void _ensureRequestBody(LiveCaptureSource source, {bool force = false}) {
    final id = source.selectedId;
    if (id == null) return;
    if (!force && _requestBodyLoadFor == id) return;
    _requestBodyLoadFor = id;
    unawaited(source.loadRequestBody());
  }

  void _selectBodyMode(LiveCaptureSource source, _BodyMode mode) {
    if (_bodyMode == mode) return;
    _bodyMode = mode;
    if (mode == _BodyMode.edit) _bodyEditFor = source.selectedId;
    _notifyInspector();
  }

  Future<void> _loadFrames() async {
    final source = _source;
    final id = source?.selectedId;
    if (source == null || id == null) return;

    if (!_framesLoading || _framesError != null) {
      _framesLoading = true;
      _framesError = null;
      _notifyInspector();
    }
    try {
      final page = await source.frames(id);
      if (!mounted || _source?.selectedId != id) return;
      _frames = page.frames;
      _framesLive = page.live;
      _framesMaxPayload = page.maxPayloadBytes;
      _framesLoading = false;
      _notifyInspector();
    } catch (exception) {
      if (!mounted) return;
      _framesError = '$exception';
      _framesLive = false;
      _framesLoading = false;
      _notifyInspector();
    }
  }

  /// Refresh the Events tab from the store and merge any live events already
  /// seen for this exchange. Live appends do not need an RPC.
  Future<void> _loadSse() async {
    final source = _source;
    final id = source?.selectedId;
    if (source == null || id == null) return;

    if (_sseExchangeId != id || !_sseLoading || _sseError != null) {
      _sseExchangeId = id;
      _sseLoading = true;
      _sseError = null;
      _notifyInspector();
    }
    try {
      final page = await source.sseEvents(id);
      if (!mounted || _source?.selectedId != id) return;
      _sseEvents = _mergeSse(page.events, source.liveSseEvents(id));
      _sseTotal = page.total;
      _sseLoading = false;
      _notifyInspector();
    } catch (exception) {
      if (!mounted || _source?.selectedId != id) return;
      _sseError = '$exception';
      _sseLoading = false;
      _notifyInspector();
    }
  }

  /// Merge stored events with live ones by sequence, keeping the stored object
  /// (it carries the blob ref) and ordering oldest first.
  static List<SseEvent> _mergeSse(List<SseEvent> stored, List<SseEvent> live) {
    if (live.isEmpty) return stored;
    final bySequence = <int, SseEvent>{
      for (final event in stored) event.sequence.toInt(): event,
    };
    for (final event in live) {
      bySequence.putIfAbsent(event.sequence.toInt(), () => event);
    }
    final sequences = bySequence.keys.toList()..sort();
    return [for (final sequence in sequences) bySequence[sequence]!];
  }

  /// Disposes a draft after the frame that replaces its widgets, so unmounting
  /// fields never touch a controller that is already gone.
  void _retireHeaderDraft(_HeaderDraft? draft) {
    if (draft == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) => draft.dispose());
  }

  /// The draft for the selected exchange, seeded from its request headers.
  ///
  /// Re-seeds while untouched if the live headers arrive or change; once the
  /// user has edited something the draft wins until the row is left.
  _HeaderDraft _headerDraftFor(String exchangeId, CapturedExchange exchange) {
    var draft = _headerDraft;
    if (draft == null || draft.exchangeId != exchangeId) {
      _retireHeaderDraft(draft);
      draft = _headerDraft = _HeaderDraft(exchangeId, exchange.requestHeaders);
    } else if (!draft.isDirty &&
        !_sameHeaders(draft.captured, exchange.requestHeaders)) {
      _retireHeaderDraft(draft);
      draft = _headerDraft = _HeaderDraft(exchangeId, exchange.requestHeaders);
    }
    return draft;
  }

  static bool _sameHeaders(Map<String, String> a, Map<String, String> b) {
    if (a.length != b.length) return false;
    for (final entry in a.entries) {
      if (b[entry.key] != entry.value) return false;
    }
    return true;
  }

  /// Header changes for a replay: the full edited request-header list plus
  /// the captured names that were removed. Both are empty when nothing
  /// changed, so the daemon keeps the stored headers untouched.
  (List<(String, String)>, List<String>) _headerOverride(
    String exchangeId,
    CapturedExchange exchange,
  ) {
    final draft = _headerDraftFor(exchangeId, exchange);
    return draft.isDirty
        ? (draft.overrides, draft.removals)
        : (const [], const []);
  }

  /// Open the selected captured exchange as a draft on the API page. The
  /// request body blob is fetched when the daemon stored one, so the draft gets
  /// the exact bytes the client sent; failures leave the draft bodyless.
  Future<void> _sendCapturedToApi() async {
    final source = _source;
    final exchange = source?.selectedExchange;
    if (source == null || exchange == null) return;
    if (source.selectedHasRequestBody &&
        source.selectedRequestBodyBytes == null) {
      try {
        await source.loadRequestBody();
      } catch (_) {
        // The draft still carries method/URL/headers.
      }
    }
    // The cookie jar is the bridge into the API client: when the captured
    // request had no Cookie header, prefill one from active jar cookies for
    // this host. An existing header always wins.
    var requestHeaders = exchange.requestHeaders;
    try {
      final jar = await _cookieJarStore.load();
      requestHeaders = withJarCookieHeader(requestHeaders, exchange.host, jar);
    } on Object {
      // A missing or unreadable jar must never block Send to API.
    }
    final request = ApiRequest.fromCaptured(
      method: exchange.method,
      url: capturedUrl(
        host: exchange.host,
        path: exchange.path,
        scheme: exchange.scheme.isEmpty ? null : exchange.scheme,
      ),
      headers: requestHeaders,
      bodyBytes: source.selectedRequestBodyBytes,
    );
    await _api.openDraft(request);
    if (!mounted) return;
    setState(() => _section = _Section.api);
  }

  /// Open the persisted cookie jar for the selected exchange (or all hosts
  /// when the palette is used with no selection).
  void _openCookieJar() {
    final exchange = _source?.selectedExchange;
    setState(() {
      _cookieJarOpen = true;
      _cookieJarHost = exchange?.host ?? '';
      _cookieJarRequestHeaders = exchange?.requestHeaders ?? const {};
      _cookieJarResponseHeaders = exchange?.responseHeaders ?? const {};
    });
  }

  void _closeCookieJar() {
    if (!_cookieJarOpen) return;
    setState(() => _cookieJarOpen = false);
  }

  Future<void> _replay() async {
    final source = _source;
    final id = source?.selectedId;
    if (source == null || id == null) return;

    if (!_replayBusy || _replayStatus != null) {
      _replayBusy = true;
      _replayStatus = null;
      _notifyInspector();
    }

    try {
      final exchange = source.selectedExchange;
      final (headers, removeHeaders) = exchange == null
          ? (const <(String, String)>[], const <String>[])
          : _headerOverride(id, exchange);

      Uint8List? override;
      // The response editor is only consulted when the user actually opened
      // Edit for this exchange. Merely viewing a body (the default) sends no
      // override, so a stale or unloaded editor can never rewrite a replay.
      if (_bodyEditFor == id) {
        final edited = await _bodyController.getValue();
        final original = source.selectedBody ?? '';
        // An editor that is still loading returns ''; never replay an empty
        // body by accident.
        if (edited != original && (edited.isNotEmpty || original.isEmpty)) {
          override = Uint8List.fromList(utf8.encode(edited));
        }
      }

      final result = await source.replay(
        id,
        headers: headers,
        removeHeaders: removeHeaders,
        body: override,
      );
      if (!mounted) return;
      if (!result.hasCompleted()) {
        _replayStatus = 'Replay sent';
        _notifyInspector();
        return;
      }
      final completed = result.completed;
      _replayStatus =
          'Replay → ${completed.statusCode} in '
          '${completed.hasTiming() ? completed.timing.ttfbMs : 0} ms';
      _notifyInspector();
    } catch (exception) {
      if (!mounted) return;
      _replayStatus = 'Replay failed: $exception';
      _notifyInspector();
    } finally {
      if (mounted && _replayBusy) {
        _replayBusy = false;
        _notifyInspector();
      }
    }
  }

  Future<void> _openSessions() async {
    await _source?.refreshSessions();
    if (mounted) setState(() => _sessionsOpen = true);
  }

  /// Stop the daemon's active session. The selected rows stay on screen and
  /// the session reads `closed`; New starts a fresh session afterwards.
  Future<void> _stopSession() async {
    await _source?.stopSession();
  }

  /// Build a redacted report for the selected exchange and show its preview.
  ///
  /// Bodies arrive asynchronously; do not block the action on a slow blob.
  /// The report notes a body that is still loading instead.
  Future<void> _openShareReport() async {
    final source = _source;
    final exchange = source?.selectedExchange;
    if (source == null || exchange == null) return;

    if (source.selectedHasRequestBody &&
        source.selectedRequestBodyBytes == null) {
      unawaited(source.loadRequestBody());
    }
    unawaited(source.loadSelectedResponseBody());

    final requestBytes = source.selectedRequestBodyBytes;
    final requestBody = requestBytes == null
        ? null
        : const Utf8Decoder(allowMalformed: true).convert(requestBytes);
    final requestNote = source.selectedHasRequestBody && requestBytes == null
        ? '(request body not loaded)'
        : null;
    final responseBody = source.selectedBodyLoading
        ? '(response body still loading)'
        : exchange.responseBody;
    final report = ShareReport.fromExchange(
      exchange: exchange,
      sessionLabel: source.sessionLabel,
      appVersion: htkAppVersion,
      appBuild: htkAppBuildNumber,
      platform:
          '${Platform.operatingSystem} ${Platform.operatingSystemVersion}',
      requestBody: requestBody ?? requestNote,
      responseBody: responseBody,
      generatedAt: DateTime.now(),
    );
    setState(() {
      _shareReport = report;
      _shareOpen = true;
    });
  }

  void _openExplainer() {
    final exchange = _source?.selectedExchange;
    if (exchange == null) return;
    setState(() => _explainExchange = exchange);
  }

  /// Build a local, unredacted code snippet for the selected request.
  Future<void> _openCopyAs() async {
    final source = _source;
    final exchange = source?.selectedExchange;
    if (source == null || exchange == null) return;

    if (source.selectedHasRequestBody &&
        source.selectedRequestBodyBytes == null) {
      try {
        await source.loadRequestBody().timeout(const Duration(seconds: 2));
      } on TimeoutException {
        // Build the snippet without the body rather than blocking the action.
      }
    }
    if (!mounted) return;

    final bytes = source.selectedRequestBodyBytes;
    final body = bytes == null
        ? null
        : const Utf8Decoder(allowMalformed: true).convert(bytes);
    setState(() {
      _snippetRequest = SnippetRequest(
        method: exchange.method,
        url: capturedUrl(
          host: exchange.host,
          path: exchange.path,
          scheme: exchange.scheme.isEmpty ? null : exchange.scheme,
        ),
        headers: exchange.requestHeaders,
        body: body,
        status: exchange.status,
      );
      _snippetOpen = true;
    });
  }

  /// Load the selected exchange's bodies and build the shared redacted input.
  ///
  /// Bodies are best-effort: the runner gets whatever is loaded quickly and
  /// never blocks the dialog on a slow blob. [buildPluginHookInput] redacts
  /// credentials and caps what reaches the hook.
  Future<({Map<String, Object?> input, String label})?> _preparePluginInput(
    String hook,
  ) async {
    final source = _source;
    final exchange = source?.selectedExchange;
    if (source == null || exchange == null) return null;

    if (source.selectedHasRequestBody &&
        source.selectedRequestBodyBytes == null) {
      try {
        await source.loadRequestBody().timeout(const Duration(seconds: 2));
      } on Object {
        // Run with an empty request body instead of blocking the action on a
        // slow or failed blob.
      }
    }
    if (source.selectedHasBlob && source.selectedBody == null) {
      try {
        await source.loadSelectedResponseBody().timeout(
          const Duration(seconds: 2),
        );
      } on Object {
        // Fall back to the row's existing (possibly empty) body.
      }
    }
    if (!mounted) return null;

    final requestBytes = source.selectedRequestBodyBytes;
    final requestBody = requestBytes == null
        ? null
        : const Utf8Decoder(allowMalformed: true).convert(requestBytes);
    return (
      input: buildPluginHookInput(
        exchange: exchange,
        requestBody: requestBody,
        responseBody: source.selectedBody ?? exchange.responseBody,
        hook: hook,
      ),
      label: '${exchange.method} ${exchange.host}${exchange.path}',
    );
  }

  /// Open the manual plugin runner for the selected exchange (raw output).
  Future<void> _openRunPlugin() async {
    if (_pluginViewOpen) _closeViewPlugin();
    if (_pluginExportOpen) _closeExportPlugin();
    final prepared = await _preparePluginInput(exchangeHookId);
    if (prepared == null || !mounted) return;

    final runner = _pluginRunner ??=
        widget.pluginHookRunnerFactory?.call() ?? createPluginHookRunner();
    setState(() {
      _pluginRunInput = prepared.input;
      _pluginRunLabel = prepared.label;
      _pluginRunner = runner;
      _pluginRunOpen = true;
    });
  }

  void _closeRunPlugin() {
    final runner = _pluginRunner;
    _pluginRunner = null;
    if (runner != null) unawaited(runner.dispose());
    if (!mounted) return;
    setState(() {
      _pluginRunOpen = false;
      _pluginRunInput = null;
    });
  }

  /// Open a read-only custom view for the selected exchange.
  Future<void> _openViewPlugin() async {
    if (_pluginRunOpen) _closeRunPlugin();
    if (_pluginExportOpen) _closeExportPlugin();
    if (_pluginViewOpen) _closeViewPlugin();
    final prepared = await _preparePluginInput(viewHookId);
    if (prepared == null || !mounted) return;

    final runner = _pluginViewRunner ??=
        widget.pluginHookRunnerFactory?.call() ?? createPluginHookRunner();
    setState(() {
      _pluginViewInput = prepared.input;
      _pluginViewLabel = prepared.label;
      _pluginViewRunner = runner;
      _pluginViewOpen = true;
    });
  }

  void _closeViewPlugin() {
    final runner = _pluginViewRunner;
    _pluginViewRunner = null;
    if (runner != null) unawaited(runner.dispose());
    if (!mounted) return;
    setState(() {
      _pluginViewOpen = false;
      _pluginViewInput = null;
    });
  }

  /// Open the local text exporter for the selected exchange.
  Future<void> _openExportPlugin() async {
    if (_pluginRunOpen) _closeRunPlugin();
    if (_pluginViewOpen) _closeViewPlugin();
    if (_pluginExportOpen) _closeExportPlugin();
    final prepared = await _preparePluginInput(exportHookId);
    if (prepared == null || !mounted) return;

    final runner = _pluginExportRunner ??=
        widget.pluginHookRunnerFactory?.call() ?? createPluginHookRunner();
    setState(() {
      _pluginExportInput = prepared.input;
      _pluginExportLabel = prepared.label;
      _pluginExportRunner = runner;
      _pluginExportOpen = true;
    });
  }

  void _closeExportPlugin() {
    final runner = _pluginExportRunner;
    _pluginExportRunner = null;
    if (runner != null) unawaited(runner.dispose());
    if (!mounted) return;
    setState(() {
      _pluginExportOpen = false;
      _pluginExportInput = null;
    });
  }

  /// Compare the selected response with the nearest earlier matching request.
  Future<void> _openResponseDiff() async {
    final source = _source;
    final current = source?.selectedExchange;
    if (source == null || current == null) return;
    final previous = source.previousComparableTo(current);
    if (previous == null) return;

    final previousBytes = await source.responseBytesFor(previous);
    final currentBytes = await source.responseBytesFor(current);
    if (!mounted) return;
    String decode(Uint8List? bytes) => bytes == null
        ? ''
        : const Utf8Decoder(allowMalformed: true).convert(bytes);
    setState(() {
      _diffText = buildResponseDiff(
        previous: previous,
        current: current,
        previousBody: decode(previousBytes),
        currentBody: decode(currentBytes),
      );
      _diffOpen = true;
    });
  }

  /// Open the OpenAPI contract checker for the selected exchange.
  void _openContractDialog() {
    final source = _source;
    final exchange = source?.selectedExchange;
    if (source == null || exchange == null) return;
    final requestBytes = source.selectedRequestBodyBytes;
    final requestBody = requestBytes == null
        ? null
        : const Utf8Decoder(allowMalformed: true).convert(requestBytes);
    setState(() {
      _contractRequest = ContractRequest(
        method: exchange.method,
        url: capturedUrl(
          host: exchange.host,
          path: exchange.path,
          scheme: exchange.scheme.isEmpty ? null : exchange.scheme,
        ),
        status: exchange.status,
        requestHeaders: exchange.requestHeaders,
        responseHeaders: exchange.responseHeaders,
        requestBody: requestBody,
        responseBody: exchange.responseBody,
      );
      _contractOpen = true;
    });
  }

  Future<void> _loadAnnotations() async {
    try {
      final annotations = await _annotationStore.load();
      if (!mounted) return;
      setState(() => _annotations = annotations);
      _pruneInvalidTags();
      _reconcileSelectionWithFilter();
    } on Object {
      // Notes are optional; a broken file must not block capture.
    }
  }

  Future<void> _saveAnnotation(
    String key,
    String note,
    List<String> tags,
  ) async {
    final annotation = ExchangeAnnotation(note: note.trim(), tags: tags);
    final next = Map<String, ExchangeAnnotation>.of(_annotations);
    if (annotation.isEmpty) {
      next.remove(key);
    } else {
      next[key] = annotation;
    }
    await _annotationStore.save(next);
    if (!mounted) return;
    setState(() => _annotations = next);
    _pruneInvalidTags();
    _reconcileSelectionWithFilter();
  }

  Future<void> _openMocks() async {
    setState(() {
      _mocksOpen = true;
      _mocksBusy = true;
      _mocksError = null;
      _mocksStatus = null;
    });
    try {
      final mocks = await _mockStore.load();
      if (!mounted) return;
      setState(() => _mocks = mocks);
    } catch (error) {
      if (!mounted) return;
      setState(() => _mocksError = 'Could not load mocks: $error');
    } finally {
      if (mounted) setState(() => _mocksBusy = false);
    }
  }

  /// Turn the selected response into a mock and apply it immediately.
  Future<void> _mockSelectedResponse() async {
    final source = _source;
    final exchange = source?.selectedExchange;
    if (source == null || exchange == null) return;
    setState(() {
      _mocksBusy = true;
      _mocksError = null;
      _mocksStatus = null;
    });
    try {
      final bytes = await source.responseBytesFor(exchange);
      final body = bytes == null
          ? exchange.responseBody
          : const Utf8Decoder(allowMalformed: true).convert(bytes);
      final mocks = await _mockStore.load();
      final entry = mockFromCapture(
        id: DateTime.now().microsecondsSinceEpoch.toString(),
        method: exchange.method,
        host: exchange.host,
        path: exchange.path,
        status: exchange.status,
        responseHeaders: exchange.responseHeaders,
        body: body,
      );
      final next = [...mocks, entry];
      await _mockStore.save(next);
      if (!mounted) return;
      setState(() {
        _mocks = next;
        _mocksOpen = true;
      });
      await _applyMocks();
      if (!mounted) return;
      setState(() => _mocksStatus = 'Mock added and applied.');
    } catch (error) {
      if (!mounted) return;
      setState(() => _mocksError = 'Could not create mock: $error');
    } finally {
      if (mounted) setState(() => _mocksBusy = false);
    }
  }

  Future<void> _toggleMock(MockEntry mock) async {
    final next = [
      for (final entry in _mocks)
        entry.id == mock.id ? entry.copyWith(enabled: !entry.enabled) : entry,
    ];
    await _saveAndApplyMocks(next);
  }

  Future<void> _deleteMock(MockEntry mock) async {
    final next = [
      for (final entry in _mocks)
        if (entry.id != mock.id) entry,
    ];
    await _saveAndApplyMocks(next);
  }

  Future<void> _saveAndApplyMocks(List<MockEntry> next) async {
    setState(() {
      _mocks = next;
      _mocksBusy = true;
      _mocksError = null;
    });
    try {
      await _mockStore.save(next);
      await _applyMocks();
    } catch (error) {
      if (!mounted) return;
      setState(() => _mocksError = 'Could not save mocks: $error');
    } finally {
      if (mounted) setState(() => _mocksBusy = false);
    }
  }

  Future<void> _applyMocks() async {
    final source = _source;
    if (source == null) {
      if (mounted) setState(() => _mocksError = 'Connect to the daemon first.');
      return;
    }
    final existing = parseRules(await source.client.getRules());
    final merged = applyMocksToRules(existing, _mocks);
    await source.client.setRules(encodeRules(merged));
    if (!mounted) return;
    setState(() {
      _mocksError = null;
      _mocksStatus =
          'Applied ${_mocks.where((mock) => mock.enabled).length} mock'
          '${_mocks.where((mock) => mock.enabled).length == 1 ? '' : 's'}.';
    });
  }

  Future<String> _saveShareReport(
    ShareReport report,
    ShareReportFormat format,
  ) async {
    final directory = widget.shareDirectory ?? defaultShareDirectory();
    Directory(directory).createSync(recursive: true);
    final file = File(
      '$directory${Platform.pathSeparator}${report.fileName(format)}',
    );
    await file.writeAsString(report.textFor(format), flush: true);
    return file.path;
  }

  /// Start a fresh session. When one is recording, confirm first: stopping it
  /// closes the session's capture even though its rows stay available.
  void _requestNewSession() {
    final source = _source;
    if (source == null || !source.connected || source.sessionBusy) return;
    if (source.activeSessionId != null) {
      setState(() => _confirmNewSession = true);
      return;
    }
    unawaited(source.newSession());
  }

  Future<void> _startNewSession() async {
    if (mounted) setState(() => _confirmNewSession = false);
    await _source?.newSession();
  }

  /// Jump to the 1-based stored request number (oldest = 1), loading older
  /// pages as needed, then reveal the row in the list.
  Future<void> _jumpToRequest(int oneBased) async {
    final source = _source;
    if (source == null) return;
    if (_filter.isActive) _setFilter(const CaptureFilter());
    final jumped = await source.jumpToSession(oneBased);
    if (!mounted || !jumped) return;
    _revealRow(source.selected);
  }

  Future<void> _refreshSystem() async {
    try {
      final service = _service ?? await _system.primaryService();
      final caPath = _source?.daemon?.caPath;
      final proxy = service == null ? null : await _system.proxyStatus(service);
      final trusted = caPath == null
          ? false
          : await _system.isCaTrusted(caPath);
      if (!mounted) return;
      setState(() {
        _service = service;
        _proxy = proxy;
        _trusted = trusted;
        _setupBusy = false;
      });
      unawaited(_syncShell());
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _setupError = '$exception';
        _setupBusy = false;
      });
    }
  }

  Future<void> _toggleProxy() async {
    final service = _service;
    final daemon = _source?.daemon;
    if (service == null || daemon == null) return;
    final enable =
        !(_proxy?.matches(daemon.proxyHost, daemon.proxyPort) ?? false);
    setState(() {
      _setupBusy = true;
      _setupError = null;
    });
    try {
      await _system.setProxy(
        service: service,
        host: daemon.proxyHost,
        port: daemon.proxyPort,
        enabled: enable,
      );
      _proxyEnabledByUs = enable;
      await _refreshSystem();
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _setupError = '$exception';
        _setupBusy = false;
      });
    }
  }

  Future<void> _toggleTrust() async {
    final caPath = _source?.daemon?.caPath;
    if (caPath == null) return;
    final trust = !(_trusted ?? false);
    setState(() {
      _setupBusy = true;
      _setupError = null;
    });
    try {
      await _system.setCaTrust(caPath: caPath, trusted: trust);
      await _refreshSystem();
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _setupError = '$exception';
        _setupBusy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final content = FocusScope(
      node: _screenScope,
      autofocus: true,
      onKeyEvent: _handleKeyEvent,
      child: ColoredBox(
        color: c.canvas,
        child: Stack(
          children: [
            Column(
              children: [
                // Row bursts rebuild only these scoped regions, never the
                // inspector or the body viewer.
                ValueListenableBuilder<bool>(
                  valueListenable: _follow,
                  builder: (context, follow, _) => ValueListenableBuilder<int>(
                    valueListenable: _commandBarRevision,
                    builder: (context, _, _) {
                      _lastCommandBarSnapshot = _commandBarSnapshot(_source);
                      return _CommandBar(
                        source: _source,
                        follow: follow,
                        capture: _section == _Section.capture,
                        onToggleFollow: _toggleFollow,
                        onOpenSetup: () => unawaited(_openSystem()),
                        onOpenSessions: _openSessions,
                        onStopSession: () => unawaited(_stopSession()),
                        onNewSession: _requestNewSession,
                        searchController: _searchController,
                        searchFocus: _searchFocus,
                        searching: _source?.searching ?? false,
                        onSearchChanged: _onSearchChanged,
                        onSearchSubmitted: _submitSearch,
                        onClearSearch: _clearSearch,
                        onCancelSearch: _cancelSearch,
                      );
                    },
                  ),
                ),
                const Hairline(),
                if (_orphanProxy) ...[
                  _OrphanProxyBanner(
                    busy: _setupBusy,
                    onDisable: _disableOrphanProxy,
                  ),
                  const Hairline(),
                ],
                Expanded(
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      _Rail(
                        selected: _section,
                        pausedCount: _pausedCount,
                        onSelect: _selectSection,
                        appearance: _appearance,
                      ),
                      const Hairline(axis: Axis.vertical),
                      Expanded(child: _buildSection()),
                    ],
                  ),
                ),
                const Hairline(),
                ValueListenableBuilder<int>(
                  valueListenable: _statusBarRevision,
                  builder: (context, _, _) {
                    _lastStatusBarSnapshot = _statusBarSnapshot(_source);
                    return _StatusBar(
                      source: _source,
                      pauseStatus: _pauseAutoResumeStatus,
                      pauseError: _pauseAutoResumeError,
                    );
                  },
                ),
              ],
            ),
            if (_sessionsOpen)
              Positioned.fill(
                child: _SessionsOverlay(
                  source: _source,
                  onSelect: (id) {
                    _searchDebounce?.cancel();
                    _searchController.clear();
                    unawaited(_source?.selectSession(id));
                    setState(() => _sessionsOpen = false);
                  },
                  onClose: () => setState(() => _sessionsOpen = false),
                  onImportHar: () {
                    setState(() {
                      _sessionsOpen = false;
                      _section = _Section.harImport;
                    });
                  },
                ),
              ),
            if (_viewsOpen && _section == _Section.capture)
              Positioned.fill(
                child: CaptureViewsPanel(
                  views: _views,
                  filter: _filter,
                  nameController: _viewNameController,
                  error: _viewsError,
                  onSave: (name) => unawaited(_saveView(name)),
                  onApply: _applyView,
                  onDelete: (view) => unawaited(_deleteView(view)),
                  onClose: _closeViews,
                ),
              ),
            if (_confirmNewSession)
              Positioned.fill(
                child: _NewSessionDialog(
                  sessionLabel: _source?.sessionLabel ?? '',
                  onCancel: () => setState(() => _confirmNewSession = false),
                  onConfirm: () => unawaited(_startNewSession()),
                ),
              ),
            if (_shareOpen && _shareReport != null)
              Positioned.fill(
                child: ShareReportDialog(
                  report: _shareReport!,
                  onClose: () => setState(() => _shareOpen = false),
                  onSave: (format) => _saveShareReport(_shareReport!, format),
                ),
              ),
            if (_snippetOpen && _snippetRequest != null)
              Positioned.fill(
                child: CodeSnippetDialog(
                  request: _snippetRequest!,
                  onClose: () => setState(() => _snippetOpen = false),
                ),
              ),
            if (_diffOpen && _diffText != null)
              Positioned.fill(
                child: ResponseDiffDialog(
                  diff: _diffText!,
                  onClose: () => setState(() => _diffOpen = false),
                ),
              ),
            if (_contractOpen && _contractRequest != null)
              Positioned.fill(
                child: OpenApiContractDialog(
                  request: _contractRequest!,
                  initialContract: _contract,
                  initialSource: _contractSource,
                  onLoaded: (contract, source) => setState(() {
                    _contract = contract;
                    _contractSource = source;
                  }),
                  onClose: () => setState(() => _contractOpen = false),
                ),
              ),
            if (_jwtOpen && _jwtToken != null)
              Positioned.fill(
                child: JwtDetailsDialog(
                  token: _jwtToken!,
                  onClose: () => setState(() => _jwtOpen = false),
                ),
              ),
            if (_cookieJarOpen)
              Positioned.fill(
                child: CookieJarDialog(
                  store: _cookieJarStore,
                  host: _cookieJarHost,
                  requestHeaders: _cookieJarRequestHeaders,
                  responseHeaders: _cookieJarResponseHeaders,
                  onClose: _closeCookieJar,
                ),
              ),
            if (_explainExchange != null)
              Positioned.fill(
                child: ExchangeExplainerDialog(
                  exchange: _explainExchange!,
                  aiStore: _aiSettingsStore,
                  onClose: () => setState(() => _explainExchange = null),
                ),
              ),
            if (_pluginRunOpen &&
                _pluginRunInput != null &&
                _pluginRunner != null)
              Positioned.fill(
                child: RunPluginDialog(
                  store: _pluginStore,
                  runner: _pluginRunner!,
                  input: _pluginRunInput!,
                  exchangeLabel: _pluginRunLabel,
                  onClose: _closeRunPlugin,
                ),
              ),
            if (_pluginViewOpen &&
                _pluginViewInput != null &&
                _pluginViewRunner != null)
              Positioned.fill(
                child: ViewPluginDialog(
                  store: _pluginStore,
                  runner: _pluginViewRunner!,
                  input: _pluginViewInput!,
                  exchangeLabel: _pluginViewLabel,
                  onClose: _closeViewPlugin,
                ),
              ),
            if (_pluginExportOpen &&
                _pluginExportInput != null &&
                _pluginExportRunner != null)
              Positioned.fill(
                child: ExportPluginDialog(
                  store: _pluginStore,
                  runner: _pluginExportRunner!,
                  input: _pluginExportInput!,
                  exchangeLabel: _pluginExportLabel,
                  saveDirectory: widget.pluginExportDirectory,
                  onClose: _closeExportPlugin,
                ),
              ),
            if (_mocksOpen)
              Positioned.fill(
                child: MocksOverlay(
                  mocks: _mocks,
                  busy: _mocksBusy,
                  error: _mocksError,
                  status: _mocksStatus,
                  onToggle: (mock) => unawaited(_toggleMock(mock)),
                  onDelete: (mock) => unawaited(_deleteMock(mock)),
                  onApply: () => unawaited(_saveAndApplyMocks(_mocks)),
                  onClose: () => setState(() => _mocksOpen = false),
                ),
              ),
          ],
        ),
      ),
    );

    // The app's Navigator owns a real Overlay; the palette and help panel ride
    // on it rather than inventing a second navigator. Bare widget tests and
    // design previews have no Overlay, so the same panels render over the
    // screen Stack instead.
    if (Overlay.maybeOf(context) == null) {
      return Stack(
        children: [
          content,
          if (_paletteOpen) Positioned.fill(child: _buildPalettePanel()),
          if (_helpOpen) Positioned.fill(child: _buildHelpPanel()),
        ],
      );
    }
    return OverlayPortal(
      controller: _palettePortal,
      overlayChildBuilder: (context) => Positioned.fill(
        child: _helpOpen
            ? _buildHelpPanel()
            : _paletteOpen
            ? _buildPalettePanel()
            : const SizedBox.shrink(),
      ),
      child: content,
    );
  }

  Widget _buildPalettePanel() {
    return FocusScope(
      autofocus: true,
      child: CommandPalette(actions: _paletteActions(), onClose: _closePalette),
    );
  }

  Widget _buildHelpPanel() {
    return FocusScope(
      autofocus: true,
      child: ShortcutsHelpPanel(
        entries: _shortcutReference,
        onClose: _closeHelp,
      ),
    );
  }

  /// The rail's selected content. Capture is the list + inspector; the other
  /// sections embed the former overlays as full-pane pages.
  Widget _buildSection() {
    final source = _source;
    switch (_section) {
      case _Section.capture:
        return _buildCapture();
      case _Section.api:
        return ApiClientPage(
          key: const ValueKey('api-page'),
          controller: _api,
          monacoEnabled: widget.monacoEnabled,
        );
      case _Section.rules:
        if (source == null) {
          return const _EmptyState(
            title: 'Rules unavailable',
            detail: 'Connect to the daemon to edit interception rules.',
          );
        }
        return RulesOverlay(
          key: const ValueKey('rules-page'),
          client: source.client,
          embedded: true,
          pauseConditionStore: _pauseConditionStore,
          onClose: _showCapture,
        );
      case _Section.harImport:
        if (source == null) {
          return const _EmptyState(
            title: 'Import unavailable',
            detail: 'Connect to the daemon to import a HAR.',
          );
        }
        return HarImportPage(
          key: const ValueKey('har-import-page'),
          initialSource: _harInitialSource,
          autoImport: _harAutoImport,
          onImport: (request) => importHarWithClient(source.client, request),
          onImported: (outcome) {
            // Leave the import page immediately; the new session loads in the
            // background so a slow refresh cannot strand the user here.
            setState(() {
              _section = _Section.capture;
              _harInitialSource = null;
              _harAutoImport = false;
            });
            unawaited(_selectImportedSession(source, outcome.sessionId));
          },
        );
      case _Section.paused:
        if (source == null) {
          return const _EmptyState(
            title: 'Nothing paused',
            detail: 'Connect to the daemon to see paused exchanges.',
          );
        }
        return PausedOverlay(
          key: const ValueKey('paused-page'),
          client: source.client,
          embedded: true,
          pauseConditions: _pauseConditionsByRule,
          onChanged: (paused) => unawaited(_handlePaused(paused)),
          onClose: _showCapture,
        );
      case _Section.system:
        return _SetupOverlay(
          key: const ValueKey('system-page'),
          service: _service,
          proxy: _proxy,
          trusted: _trusted,
          daemon: source?.daemon,
          busy: _setupBusy,
          error: _setupError,
          onToggleProxy: _toggleProxy,
          onToggleTrust: _toggleTrust,
          onRefresh: _refreshSystem,
          onClose: _showCapture,
          embedded: true,
          restartBusy: _restartingDaemon,
          restartStatus: _restartStatus,
          restartError: _restartError,
          onRestartDaemon: () => unawaited(_restartDaemon()),
        );
      case _Section.devices:
        return DevicesPage(
          key: _devicesKey,
          client: source?.client,
          connected: source?.connected ?? false,
        );
      case _Section.settings:
        return _SettingsPage(
          proxyHost: source?.daemon?.proxyHost,
          proxyPort: source?.daemon?.proxyPort,
          h3Address: source?.daemon?.h3Address,
          caPath: source?.daemon?.caPath,
          viewsPath: _viewsStore.path,
          pluginStore: _pluginStore,
          connected: source?.connected ?? false,
          client: source?.client,
          shell: _shell,
          daemonVersion: _daemonVersion,
          daemonManaged: _supervisor.owned,
          daemonPid: _supervisor.pid,
          appearance: _appearance,
          buildDiagnostics: _buildDiagnosticsReport,
          diagnosticsDirectory: widget.diagnosticsDirectory,
          restartBusy: _restartingDaemon,
          restartStatus: _restartStatus,
          restartError: _restartError,
          onRestartDaemon: () => unawaited(_restartDaemon()),
        );
    }
  }

  Widget _buildCapture() {
    return Row(
      key: const ValueKey('capture-section'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(
          flex: 61,
          child: ValueListenableBuilder<int>(
            valueListenable: _listRevision,
            builder: (context, _, _) {
              _lastListSnapshot = _listSnapshot(_source);
              return _buildList();
            },
          ),
        ),
        const Hairline(axis: Axis.vertical),
        Expanded(
          flex: 39,
          child: ValueListenableBuilder<int>(
            valueListenable: _inspectorRevision,
            builder: (context, _, _) => _buildInspector(),
          ),
        ),
      ],
    );
  }

  Widget _buildList() {
    final source = _source;
    final daemon = source?.daemon;
    final proxyOn =
        daemon != null &&
        (_proxy?.matches(daemon.proxyHost, daemon.proxyPort) ?? false);
    final needsOnboarding =
        _connecting ||
        _startingDaemon ||
        source == null ||
        !source.connected ||
        (!_onboardingDismissed &&
            source.rows.isEmpty &&
            !source.searching &&
            source.recording &&
            ((_trusted ?? false) == false || !proxyOn));

    if (needsOnboarding) {
      final connected = source?.connected ?? false;
      // A cold start races the supervisor: the first connect fails while the
      // bundled daemon is still binding. Present that as "starting" rather
      // than flashing the gRPC error before the automatic retry.
      final daemonStarting = _daemonStarting && !connected;
      final sourceReconnecting = (source?.reconnecting ?? false) && !connected;
      final transientReconnect =
          sourceReconnecting && (source?.reconnectAttempt ?? 0) <= 1;
      final connectionPending =
          _connecting ||
          _startingDaemon ||
          daemonStarting ||
          transientReconnect;
      return DaemonConnectPanel(
        connected: connected,
        reconnecting: sourceReconnecting && !daemonStarting,
        busy: connectionPending || _setupBusy,
        starting: _startingDaemon || daemonStarting,
        trusted: _trusted,
        proxyEnabled: proxyOn,
        service: _service,
        daemonLabel: daemon == null
            ? '127.0.0.1:8090'
            : '${daemon.proxyHost}:${daemon.proxyPort}',
        error: daemonStarting || transientReconnect
            ? null
            : (_error ?? source?.error),
        onStartDaemon: () => unawaited(_startDaemon()),
        onRetry: source != null ? () => unawaited(source.reconnect()) : _retry,
        onTrust: connected ? () => unawaited(_toggleTrust()) : null,
        onProxy: connected ? () => unawaited(_toggleProxy()) : null,
        onOpenSetup: () => unawaited(_openSystem()),
        onDismiss: () => setState(() => _onboardingDismissed = true),
      );
    }

    final rows = source.rows;
    final filtered = _filter.isActive ? _filteredRows : null;
    final visibleCount = filtered?.length ?? rows.length;
    final searchNotice = source.searching || source.searchError != null;
    // Only the active session can be paused; a historical session is simply
    // empty, not paused.
    final paused = !source.recording && source.canControl;
    return Column(
      children: [
        const CaptureColumnHeader(),
        CaptureFilterBar(
          filter: _filter,
          visible: visibleCount,
          total: rows.length,
          tags: _tagCountsFor(source),
          hostController: _hostFilterController,
          hostFocus: _hostFilterFocus,
          onChanged: _setFilter,
          onClear: _clearFilters,
          onClearTags: _clearTagFilters,
          onOpenViews: _openViews,
        ),
        const Hairline(),
        if (searchNotice) ...[
          _SearchBanner(
            query: source.searchQuery,
            error: source.searchError,
            matches: source.searchLoaded,
            total: source.searchTotal,
            onClear: _clearSearch,
          ),
          const Hairline(),
        ],
        if (source.searching &&
            (source.hasMoreSearch || source.searchLoadingMore)) ...[
          _PagingBar(
            buttonKey: const ValueKey('search-load-more'),
            busy: source.searchLoadingMore,
            label: 'Load more',
            detail: '${source.searchLoaded} of ${source.searchTotal} matches',
            onPressed: () => unawaited(source.loadMoreSearch()),
          ),
          const Hairline(),
        ] else if (!source.searching && source.sessionTotal > 500) ...[
          _PagingBar(
            buttonKey: const ValueKey('session-load-older'),
            busy: source.sessionLoadingOlder,
            showLoad: source.hasOlderSession || source.sessionLoadingOlder,
            label: 'Load older',
            detail:
                '${source.sessionLoaded} of ${source.sessionTotal} stored requests',
            onPressed: () => unawaited(source.loadOlderSession()),
            jumpController: _jumpController,
            jumpTotal: source.sessionTotal,
            onJump: (value) => unawaited(_jumpToRequest(value)),
          ),
          const Hairline(),
        ],
        Expanded(
          child: rows.isEmpty
              ? (paused
                    ? _EmptyState(
                        title: 'Capture paused',
                        detail: 'Recording is paused. Resume to capture new traffic.',
                        action: HtkButton(
                          key: const ValueKey('resume-capture'),
                          label: 'Resume',
                          icon: HtkIcon.play,
                          kind: HtkButtonKind.signal,
                          onPressed: () => unawaited(source.resume()),
                        ),
                      )
                    : source.searching
                    ? _EmptyState(
                        title: 'No matches',
                        detail: 'Nothing stored matches that query yet.',
                        action: HtkButton(
                          label: 'Clear search',
                          kind: HtkButtonKind.outline,
                          onPressed: _clearSearch,
                        ),
                      )
                    : _buildTrafficEmpty(source, proxyOn: proxyOn))
              : filtered != null && filtered.isEmpty
              ? _EmptyState(
                  title: 'No requests match the filters',
                  detail:
                      'Adjust the method, status, host or tag filter, or clear '
                      'them to see all captured traffic.',
                  action: HtkButton(
                    key: const ValueKey('filter-empty-clear'),
                    label: 'Clear filters',
                    kind: HtkButtonKind.outline,
                    onPressed: _clearFilters,
                  ),
                )
              : ListView.builder(
                  key: const ValueKey('capture-list'),
                  controller: _scroll,
                  padding: EdgeInsets.zero,
                  itemExtent: HtkSize.row,
                  // Rows hold no state; keeping 50k visited rows alive would
                  // only grow memory as the user scrolls.
                  addAutomaticKeepAlives: false,
                  itemCount: visibleCount,
                  itemBuilder: (context, index) {
                    final sourceIndex = filtered == null
                        ? index
                        : filtered[index].index;
                    final exchange = filtered == null
                        ? rows[index]
                        : filtered[index].exchange;
                    return GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTap: () {
                        // Keep the screen scope primary so arrows keep working
                        // after clicking a row.
                        _searchFocus.unfocus();
                        unawaited(_selectRow(sourceIndex));
                      },
                      child: CaptureRow(
                        exchange: exchange,
                        selected: source.selected == sourceIndex,
                      ),
                    );
                  },
                ),
        ),
      ],
    );
  }

  /// The empty capture pane when setup is done (Waiting for traffic) or when
  /// the user dismissed onboarding while the CA/proxy are still incomplete.
  /// The compact strip always offers **Open setup**, so Skip/Dismiss is
  /// reversible without hunting through the rail.
  Widget _buildTrafficEmpty(LiveCaptureSource source, {required bool proxyOn}) {
    final c = HtkTheme.of(context).c;
    final needsTrust = (_trusted ?? false) != true;
    final needsProxy = !proxyOn;
    final openSetup = HtkButton(
      key: const ValueKey('empty-open-setup'),
      label: 'Open setup',
      icon: HtkIcon.settings,
      kind: needsTrust || needsProxy
          ? HtkButtonKind.outline
          : HtkButtonKind.quiet,
      onPressed: () => unawaited(_openSystem()),
    );
    if (!needsTrust && !needsProxy) {
      return _EmptyState(
        title: 'Waiting for traffic',
        detail: 'Send a request through the proxy to see it here.',
        action: openSetup,
      );
    }

    final detail = _service == null
        ? 'No primary network service was found. Open setup to check the '
              'proxy and certificate, or send a request through the proxy.'
        : switch ((needsTrust, needsProxy)) {
            (true, true) =>
              'Trust the CA and enable the system proxy, or send a request '
                  'through the proxy to see it here.',
            (true, false) =>
              'Trust the certificate to capture HTTPS, or send a request '
                  'through the proxy to see it here.',
            _ =>
              'Enable the system proxy, or send a request through the proxy, '
                  'to see traffic here.',
          };
    // A top-aligned, content-sized strip: Skip/Dismiss should not replace the
    // whole capture pane with a full-height centered empty state.
    return Align(
      alignment: Alignment.topCenter,
      child: Padding(
        padding: const EdgeInsets.all(HtkSpace.x3),
        child: Container(
          key: const ValueKey('capture-ready-strip'),
          constraints: const BoxConstraints(maxWidth: 560),
          padding: const EdgeInsets.all(HtkSpace.x3),
          decoration: BoxDecoration(
            color: c.surface,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.panel),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              HtkGlyph(HtkIcon.logo, size: 20, color: c.signal),
              const SizedBox(width: HtkSpace.x3),
              ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 300),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      'Capture is ready',
                      style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      detail,
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: HtkSpace.x3),
              openSetup,
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildInspector() {
    final source = _source;
    final exchange = source?.selectedExchange;
    if (source == null || exchange == null) {
      return const _EmptyState(
        title: 'No request selected',
        detail: 'Pick a row to inspect headers and body.',
      );
    }

    final c = HtkTheme.of(context).c;
    return Container(
      color: c.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(
              HtkSpace.x3,
              HtkSpace.x3,
              HtkSpace.x3,
              HtkSpace.x2,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    MethodPill(exchange.method),
                    if (_isHttp2(exchange)) ...[
                      const SizedBox(width: 6),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 5,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          color: c.signal.withValues(alpha: 0.10),
                          borderRadius: const BorderRadius.all(HtkRadius.pill),
                          border: Border.all(
                            color: c.signal.withValues(alpha: 0.25),
                          ),
                        ),
                        child: Text(
                          'H2',
                          style: HtkType.pill.copyWith(color: c.signal),
                        ),
                      ),
                    ],
                    if (_isHttp3(exchange)) ...[
                      const SizedBox(width: 6),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 5,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          color: c.info.withValues(alpha: 0.10),
                          borderRadius: const BorderRadius.all(HtkRadius.pill),
                          border: Border.all(
                            color: c.info.withValues(alpha: 0.25),
                          ),
                        ),
                        child: Text(
                          'H3',
                          style: HtkType.pill.copyWith(color: c.info),
                        ),
                      ),
                    ],
                    if (exchange.responseHeaders['upgrade']?.toLowerCase() ==
                        'websocket') ...[
                      const SizedBox(width: 6),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 5,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          color: c.info.withValues(alpha: 0.10),
                          borderRadius: const BorderRadius.all(HtkRadius.pill),
                          border: Border.all(
                            color: c.info.withValues(alpha: 0.25),
                          ),
                        ),
                        child: Text(
                          'WS',
                          style: HtkType.pill.copyWith(color: c.info),
                        ),
                      ),
                    ],
                    const SizedBox(width: HtkSpace.x2),
                    Expanded(
                      child: Text(
                        '${exchange.host}${exchange.path}',
                        style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    StatusCode(exchange.status),
                  ],
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    Text(
                      '${exchange.durationMs} ms',
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      exchange.size,
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ],
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            child: Row(
              children: [
                HtkTab(
                  label: 'Overview',
                  selected: _tab == _InspectorTab.overview,
                  onTap: () => _selectTab(_InspectorTab.overview, exchange),
                ),
                const SizedBox(width: HtkSpace.x4),
                HtkTab(
                  label: 'Headers',
                  selected: _tab == _InspectorTab.headers,
                  count:
                      exchange.requestHeaders.length +
                      exchange.responseHeaders.length,
                  onTap: () => _selectTab(_InspectorTab.headers, exchange),
                ),
                const SizedBox(width: HtkSpace.x4),
                HtkTab(
                  label: 'Body',
                  selected: _tab == _InspectorTab.body,
                  onTap: () => _selectTab(_InspectorTab.body, exchange),
                ),
                if (_isWebSocket(exchange)) ...[
                  const SizedBox(width: HtkSpace.x4),
                  HtkTab(
                    label: 'Frames',
                    selected: _tab == _InspectorTab.frames,
                    onTap: () => _selectTab(_InspectorTab.frames, exchange),
                  ),
                ],
                if (_isEventStream(exchange)) ...[
                  const SizedBox(width: HtkSpace.x4),
                  HtkTab(
                    key: const ValueKey('sse-tab'),
                    label: 'Events',
                    selected: _tab == _InspectorTab.events,
                    count: _sseEvents.length > _sseTotal
                        ? _sseEvents.length
                        : _sseTotal,
                    onTap: () => _selectTab(_InspectorTab.events, exchange),
                  ),
                ],
              ],
            ),
          ),
          const Hairline(),
          Expanded(child: _buildTab(source, exchange)),
        ],
      ),
    );
  }

  Widget _buildTab(LiveCaptureSource source, CapturedExchange exchange) {
    switch (_tab) {
      case _InspectorTab.overview:
        return _OverviewTab(
          exchange: exchange,
          onSendToApi: () => unawaited(_sendCapturedToApi()),
          onShare: () => unawaited(_openShareReport()),
          onExplain: _openExplainer,
          onCopyAs: () => unawaited(_openCopyAs()),
          onCompare: source.previousComparableTo(exchange) == null
              ? null
              : () => unawaited(_openResponseDiff()),
          onContract: _openContractDialog,
          onMock: () => unawaited(_mockSelectedResponse()),
          onRunPlugin: () => unawaited(_openRunPlugin()),
          onViewPlugin: () => unawaited(_openViewPlugin()),
          onExportPlugin: () => unawaited(_openExportPlugin()),
          onViewJwt: (token) => setState(() {
            _jwtToken = token;
            _jwtOpen = true;
          }),
          onOpenCookieJar: _openCookieJar,
          annotation:
              _annotations[annotationKey(
                source.sessionId ?? '',
                exchange.id,
              )] ??
              ExchangeAnnotation.empty,
          onSaveAnnotation: (note, tags) => _saveAnnotation(
            annotationKey(source.sessionId ?? '', exchange.id),
            note,
            tags,
          ),
        );
      case _InspectorTab.headers:
        return _buildHeaders(source, exchange);
      case _InspectorTab.body:
        return _buildBody(source, exchange);
      case _InspectorTab.frames:
        return _buildFrames(source);
      case _InspectorTab.events:
        return _buildSse(source);
    }
  }

  Widget _buildSse(LiveCaptureSource source) {
    return SseEventList(
      exchangeId: source.selectedId ?? '',
      events: _sseEvents,
      total: _sseTotal,
      loading: _sseLoading,
      error: _sseError,
      onRefresh: () => unawaited(_loadSse()),
      loadPayload: source.client.blob,
    );
  }

  Widget _buildFrames(LiveCaptureSource source) {
    final exchangeId = source.selectedId ?? '';
    return FrameList(
      exchangeId: exchangeId,
      frames: _frames,
      loading: _framesLoading,
      error: _framesError,
      live: _framesLive,
      maxPayloadBytes: _framesMaxPayload,
      onRefresh: () => unawaited(_loadFrames()),
      loadPayload: source.client.blob,
      searchPayload: source.searchFrames,
      onSendFrame: (draft) => source.sendFrame(
        exchangeId,
        clientToServer: draft.clientToServer,
        opcode: draft.opcode,
        payload: draft.payload,
        fin: draft.fin,
        masked: draft.masked,
        fragments: draft.fragments,
      ),
    );
  }

  Widget _buildHeaders(LiveCaptureSource source, CapturedExchange exchange) {
    final id = source.selectedId ?? '';
    final draft = _headerDraftFor(id, exchange);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _buildReplayBar(),
        const Hairline(),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.all(HtkSpace.x3),
            children: [
              Row(
                children: [
                  const HtkLabel('Request'),
                  if (draft.editedCount > 0) ...[
                    const SizedBox(width: HtkSpace.x2),
                    _HeaderTag(
                      label: '${draft.editedCount} edited',
                      color: HtkTheme.of(context).c.warn,
                    ),
                  ],
                  const Spacer(),
                  HtkButton(
                    label: 'Reset all',
                    kind: HtkButtonKind.quiet,
                    onPressed: draft.isDirty
                        ? () {
                            draft.resetAll();
                            _notifyInspector();
                          }
                        : null,
                  ),
                ],
              ),
              const SizedBox(height: HtkSpace.x1),
              if (draft.rows.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: HtkSpace.x1),
                  child: Text(
                    'No request headers',
                    style: HtkType.dataStyle.copyWith(
                      color: HtkTheme.of(context).c.textTertiary,
                    ),
                  ),
                )
              else
                for (final row in draft.rows)
                  _RequestHeaderRow(
                    key: ValueKey('header-row-${row.key}'),
                    row: row,
                    onChanged: _notifyInspector,
                    onReset: () {
                      row.reset();
                      _notifyInspector();
                    },
                    onRemove: () {
                      draft.remove(row);
                      _notifyInspector();
                    },
                    onSubmitValue: () => _submitHeaderValue(draft, row),
                    onRevertName: () {
                      row.revertName();
                      _notifyInspector();
                    },
                    onRevertValue: () {
                      row.revertValue();
                      _notifyInspector();
                    },
                  ),
              const SizedBox(height: HtkSpace.x2),
              Align(
                alignment: Alignment.centerLeft,
                child: HtkButton(
                  label: 'Add header',
                  kind: HtkButtonKind.outline,
                  onPressed: () => _addHeaderRow(draft),
                ),
              ),
              if (exchange.requestTrailers.isNotEmpty) ...[
                const SizedBox(height: HtkSpace.x4),
                const HtkLabel('Request trailers'),
                const SizedBox(height: HtkSpace.x1),
                _HeaderTable(headers: exchange.requestTrailers),
              ],
              const SizedBox(height: HtkSpace.x5),
              const HtkLabel('Response'),
              const SizedBox(height: HtkSpace.x1),
              _HeaderTable(headers: exchange.responseHeaders),
              if (exchange.trailers.isNotEmpty) ...[
                const SizedBox(height: HtkSpace.x4),
                const HtkLabel('Response trailers'),
                const SizedBox(height: HtkSpace.x1),
                _HeaderTable(headers: exchange.trailers),
              ],
            ],
          ),
        ),
      ],
    );
  }

  void _addHeaderRow(_HeaderDraft draft) {
    final row = draft.addRow();
    _notifyInspector();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) row.nameFocus.requestFocus();
    });
  }

  /// Enter in a value cell commits and, on the last row, opens a fresh row.
  void _submitHeaderValue(_HeaderDraft draft, _HeaderDraftRow row) {
    final isLast = draft.rows.isNotEmpty && identical(draft.rows.last, row);
    if (!isLast || row.isBlank) {
      FocusScope.of(context).unfocus();
      return;
    }
    final next = draft.addRow();
    _notifyInspector();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) next.nameFocus.requestFocus();
    });
  }

  Widget _buildReplayBar() {
    final c = HtkTheme.of(context).c;
    return Container(
      height: 36,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      color: c.surface,
      child: Row(
        children: [
          HtkButton(
            label: 'Replay',
            icon: HtkIcon.play,
            kind: HtkButtonKind.outline,
            onPressed: _replayBusy ? null : _replay,
          ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            key: const ValueKey('api-send-captured'),
            label: 'Send to API',
            icon: HtkIcon.send,
            kind: HtkButtonKind.quiet,
            onPressed: () => unawaited(_sendCapturedToApi()),
          ),
          const SizedBox(width: HtkSpace.x2),
          if (_replayBusy)
            Text(
              'Replaying…',
              style: HtkType.numeric.copyWith(color: c.textSecondary),
            )
          else if (_replayStatus != null)
            Expanded(
              child: Text(
                _replayStatus!,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.numeric.copyWith(
                  color: _replayStatus!.startsWith('Replay failed')
                      ? c.danger
                      : c.textSecondary,
                ),
              ),
            )
          else
            const Spacer(),
        ],
      ),
    );
  }

  Widget _buildBody(LiveCaptureSource source, CapturedExchange exchange) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _buildReplayBar(),
        const Hairline(),
        _buildBodyControls(source),
        const Hairline(),
        Expanded(
          child: _bodySide == _BodySide.request
              ? _buildRequestBody(source, exchange)
              : _buildResponseBody(source, exchange),
        ),
      ],
    );
  }

  Widget _buildBodyControls(LiveCaptureSource source) {
    final c = HtkTheme.of(context).c;
    return Container(
      color: c.surface,
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      child: Row(
        children: [
          _BodySegmentTab(
            key: const ValueKey('body-side-request'),
            label: 'Request',
            selected: _bodySide == _BodySide.request,
            onTap: () => _selectBodySide(source, _BodySide.request),
          ),
          const SizedBox(width: HtkSpace.x1),
          _BodySegmentTab(
            key: const ValueKey('body-side-response'),
            label: 'Response',
            selected: _bodySide == _BodySide.response,
            onTap: () => _selectBodySide(source, _BodySide.response),
          ),
          const Spacer(),
          if (_bodySide == _BodySide.response) ...[
            _BodySegmentTab(
              key: const ValueKey('body-mode-view'),
              label: 'View',
              selected: _bodyMode == _BodyMode.view,
              onTap: () => _selectBodyMode(source, _BodyMode.view),
            ),
            const SizedBox(width: HtkSpace.x1),
            _BodySegmentTab(
              key: const ValueKey('body-mode-edit'),
              label: 'Edit',
              selected: _bodyMode == _BodyMode.edit,
              onTap: () => _selectBodyMode(source, _BodyMode.edit),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildRequestBody(
    LiveCaptureSource source,
    CapturedExchange exchange,
  ) {
    if (source.selectedRequestBodyLoading) {
      return const _EmptyState(
        title: 'Loading request body',
        detail: 'Fetching the captured bytes.',
      );
    }
    if (source.selectedRequestBodyError != null) {
      return _EmptyState(
        title: 'Could not load request body',
        detail: source.selectedRequestBodyError!,
        action: HtkButton(
          key: const ValueKey('request-body-retry'),
          label: 'Retry',
          kind: HtkButtonKind.outline,
          onPressed: () => _ensureRequestBody(source, force: true),
        ),
      );
    }
    final bytes = source.selectedRequestBodyBytes;
    if (bytes != null) {
      // Read-only: the request body is captured, not editable.
      return BodyInspectorView(
        key: ValueKey('request-body-${source.selectedId}'),
        bytes: bytes,
        contentType: exchange.requestHeaders['content-type'],
        contentEncoding: exchange.requestHeaders['grpc-encoding'],
      );
    }
    if (!source.selectedHasRequestBody) {
      final method = exchange.method.toUpperCase();
      final bodyless = method == 'GET' || method == 'HEAD';
      return _EmptyState(
        title: bodyless
            ? '$method has no request body'
            : 'No request body captured',
        detail: bodyless
            ? '$method requests normally have no body. If a body was sent, '
                  'it was not stored (over the configured capture limit).'
            : 'Requests without a body, or bodies over the configured capture '
                  'limit, are not stored.',
      );
    }
    return _EmptyState(
      title: 'Request body not loaded',
      detail: 'The captured bytes have not been fetched yet.',
      action: HtkButton(
        key: const ValueKey('request-body-load'),
        label: 'Load body',
        kind: HtkButtonKind.outline,
        onPressed: () => _ensureRequestBody(source, force: true),
      ),
    );
  }

  Widget _buildResponseBody(
    LiveCaptureSource source,
    CapturedExchange exchange,
  ) {
    final c = HtkTheme.of(context).c;
    if (source.selectedBodyLoading) {
      return const _EmptyState(title: 'Loading body', detail: '');
    }
    if (source.selectedBodyError != null) {
      return _EmptyState(
        title: 'Could not load body',
        detail: source.selectedBodyError!,
      );
    }

    final bytes = source.selectedBodyBytes;
    final body =
        source.selectedBody ??
        (bytes == null ? null : utf8.decode(bytes, allowMalformed: true));
    if (body == null) {
      return _EmptyState(
        title: source.selectedHasBlob ? 'Body not loaded' : 'No body captured',
        detail: source.selectedHasBlob
            ? 'Select the row to fetch it.'
            : 'Bodies over 1 MiB are not stored.',
      );
    }

    if (_bodyMode == _BodyMode.view) {
      return BodyInspectorView(
        key: ValueKey('response-body-${source.selectedId}'),
        bytes: bytes ?? Uint8List.fromList(utf8.encode(body)),
        contentType: exchange.responseHeaders['content-type'],
        contentEncoding: exchange.responseHeaders['grpc-encoding'],
      );
    }

    // Edit keeps today's behaviour: Monaco for text when available, plain
    // text for binaries and for platforms or tests without the WebView host.
    if (body.startsWith('<binary') ||
        !widget.monacoEnabled ||
        !MonacoPane.isSupported) {
      return SingleChildScrollView(
        padding: const EdgeInsets.all(HtkSpace.x3),
        child: Text(
          body,
          key: const ValueKey('body-edit-text'),
          style: HtkType.dataStyle.copyWith(color: c.textPrimary, height: 1.45),
        ),
      );
    }
    return MonacoPane(
      key: ValueKey('monaco-${_languageFor(exchange, body)}'),
      text: body,
      language: _languageFor(exchange, body),
      controller: _bodyController,
    );
  }

  static String _languageFor(CapturedExchange exchange, String body) {
    final type = (exchange.responseHeaders['content-type'] ?? '').toLowerCase();
    if (type.contains('json')) return 'json';
    if (type.contains('html')) return 'html';
    if (type.contains('xml')) return 'xml';
    if (type.contains('javascript')) return 'javascript';
    if (type.contains('css')) return 'css';
    final trimmed = body.trimLeft();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';
    return 'plaintext';
  }
}

/// A row in the editable request-header list.
class _HeaderDraftRow {
  _HeaderDraftRow({
    required this.key,
    this.capturedName,
    this.capturedValue,
    String name = '',
    String value = '',
  }) : nameController = TextEditingController(text: name),
       valueController = TextEditingController(text: value);

  /// Stable identity: the captured name, or a generated id for a new row.
  final String key;

  /// Null for a row the user added.
  final String? capturedName;
  final String? capturedValue;

  final TextEditingController nameController;
  final TextEditingController valueController;
  final FocusNode nameFocus = FocusNode();
  final FocusNode valueFocus = FocusNode();

  bool get isNew => capturedName == null;

  bool get isBlank =>
      nameController.text.trim().isEmpty && valueController.text.isEmpty;

  bool get valueEdited =>
      !isNew && valueController.text != (capturedValue ?? '');

  /// Whether this row would be part of a replay override.
  String? get overrideName => isNew ? nameController.text.trim() : capturedName;

  void reset() {
    valueController.text = capturedValue ?? '';
  }

  void revertName() {
    if (isNew) nameController.text = '';
  }

  void revertValue() {
    valueController.text = capturedValue ?? '';
  }

  bool _disposed = false;

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    nameController.dispose();
    valueController.dispose();
    nameFocus.dispose();
    valueFocus.dispose();
  }
}

/// Per-exchange editable view of the captured request headers.
///
/// The captured map is kept as the reset baseline; the captured exchange is
/// never mutated. Duplicate header names are already collapsed by the
/// daemon's map representation, so each row is one name; the original casing
/// is preserved and the daemon matches override names case-insensitively.
class _HeaderDraft {
  _HeaderDraft(this.exchangeId, Map<String, String> captured)
    : captured = Map.of(captured) {
    _seed();
  }

  final String exchangeId;
  final Map<String, String> captured;
  final List<_HeaderDraftRow> rows = [];
  int _nextId = 0;

  void _seed() {
    for (final entry in captured.entries) {
      rows.add(
        _HeaderDraftRow(
          key: entry.key,
          capturedName: entry.key,
          capturedValue: entry.value,
          name: entry.key,
          value: entry.value,
        ),
      );
    }
  }

  _HeaderDraftRow addRow() {
    final row = _HeaderDraftRow(key: 'new-${_nextId++}');
    rows.add(row);
    return row;
  }

  void remove(_HeaderDraftRow row) {
    if (rows.remove(row)) _retire(row);
  }

  void resetAll() {
    for (final row in rows) {
      _retire(row);
    }
    rows.clear();
    _seed();
  }

  /// Row widgets may still be mounted in this frame; dispose after they have
  /// been replaced.
  static void _retire(_HeaderDraftRow row) {
    WidgetsBinding.instance.addPostFrameCallback((_) => row.dispose());
  }

  /// How many visible changes the draft holds: edited values, added rows and
  /// removed captured headers.
  int get editedCount {
    var count = 0;
    final seen = <String>{};
    for (final row in rows) {
      if (row.isNew) {
        if (!row.isBlank) count++;
      } else {
        seen.add(row.capturedName!);
        if (row.valueEdited) count++;
      }
    }
    for (final name in captured.keys) {
      if (!seen.contains(name)) count++;
    }
    return count;
  }

  bool get isDirty => editedCount > 0;

  /// Captured header names whose row was removed.
  List<String> get removals {
    final kept = {
      for (final row in rows)
        if (!row.isNew) row.capturedName!,
    };
    return [
      for (final name in captured.keys)
        if (!kept.contains(name)) name,
    ];
  }

  /// The edited request headers, in display order. Empty-named new rows are
  /// ignored; removed captured rows are not present (they travel separately
  /// as [removals]).
  List<(String, String)> get overrides => [
    for (final row in rows)
      if (row.overrideName != null && row.overrideName!.isNotEmpty)
        (row.overrideName!, row.valueController.text),
  ];

  void dispose() {
    for (final row in rows) {
      row.dispose();
    }
    rows.clear();
  }
}

class _HeaderTag extends StatelessWidget {
  const _HeaderTag({required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: const BorderRadius.all(HtkRadius.pill),
        border: Border.all(color: color.withValues(alpha: 0.25)),
      ),
      child: Text(label, style: HtkType.pill.copyWith(color: color)),
    );
  }
}

/// One editable request-header line: name, value, reset and remove.
class _RequestHeaderRow extends StatelessWidget {
  const _RequestHeaderRow({
    super.key,
    required this.row,
    required this.onChanged,
    required this.onReset,
    required this.onRemove,
    required this.onSubmitValue,
    required this.onRevertName,
    required this.onRevertValue,
  });

  final _HeaderDraftRow row;
  final VoidCallback onChanged;
  final VoidCallback onReset;
  final VoidCallback onRemove;
  final VoidCallback onSubmitValue;
  final VoidCallback onRevertName;
  final VoidCallback onRevertValue;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final edited = row.valueEdited;
    return Container(
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          SizedBox(
            width: 170,
            child: row.isNew
                ? HtkTextField(
                    key: ValueKey('header-name-${row.key}'),
                    controller: row.nameController,
                    focusNode: row.nameFocus,
                    placeholder: 'header name',
                    onChanged: (_) => onChanged(),
                    onSubmitted: (_) => row.valueFocus.requestFocus(),
                    onCancel: onRevertName,
                  )
                : Text(
                    row.capturedName!,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                  ),
          ),
          const SizedBox(width: HtkSpace.x1),
          Expanded(
            child: HtkTextField(
              key: ValueKey('header-value-${row.key}'),
              controller: row.valueController,
              focusNode: row.valueFocus,
              placeholder: row.isNew ? 'value' : null,
              onChanged: (_) => onChanged(),
              onSubmitted: (_) => onSubmitValue(),
              onCancel: onRevertValue,
            ),
          ),
          if (edited || row.isNew) ...[
            const SizedBox(width: HtkSpace.x1),
            _HeaderTag(
              label: row.isNew ? 'new' : 'edited',
              color: row.isNew ? c.info : c.warn,
            ),
          ],
          const SizedBox(width: HtkSpace.x1),
          _HeaderRowAction(
            key: ValueKey('header-reset-${row.key}'),
            icon: HtkIcon.replay,
            label: 'Reset ${row.isNew ? 'new header' : row.capturedName}',
            onTap: onReset,
          ),
          _HeaderRowAction(
            key: ValueKey('header-remove-${row.key}'),
            icon: HtkIcon.close,
            label: 'Remove ${row.isNew ? 'new header' : row.capturedName}',
            onTap: onRemove,
          ),
        ],
      ),
    );
  }
}

/// Compact 24 px glyph button used inside editable rows.
class _HeaderRowAction extends StatefulWidget {
  const _HeaderRowAction({
    super.key,
    required this.icon,
    required this.label,
    required this.onTap,
  });

  final HtkIcon icon;
  final String label;
  final VoidCallback onTap;

  @override
  State<_HeaderRowAction> createState() => _HeaderRowActionState();
}

class _HeaderRowActionState extends State<_HeaderRowAction> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return HtkTooltip(
      message: widget.label,
      child: Semantics(
        button: true,
        label: widget.label,
        child: MouseRegion(
          cursor: SystemMouseCursors.click,
          onEnter: (_) => setState(() => _hovered = true),
          onExit: (_) => setState(() => _hovered = false),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: widget.onTap,
            child: Container(
              width: 24,
              height: 24,
              margin: const EdgeInsets.symmetric(horizontal: 1),
              decoration: BoxDecoration(
                color: _hovered ? c.raised : const Color(0x00000000),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Center(
                child: HtkGlyph(
                  widget.icon,
                  size: 13,
                  color: _hovered ? c.textPrimary : c.textTertiary,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CommandBar extends StatelessWidget {
  const _CommandBar({
    this.source,
    this.follow = true,
    this.capture = true,
    this.onToggleFollow,
    this.onOpenSetup,
    this.onOpenSessions,
    this.onStopSession,
    this.onNewSession,
    this.searchController,
    this.searchFocus,
    this.searching = false,
    this.onSearchChanged,
    this.onSearchSubmitted,
    this.onClearSearch,
    this.onCancelSearch,
  });

  final LiveCaptureSource? source;
  final bool follow;

  /// Search, Follow and the request count belong to the Capture section only.
  final bool capture;
  final VoidCallback? onToggleFollow;
  final VoidCallback? onOpenSetup;
  final VoidCallback? onOpenSessions;
  final VoidCallback? onStopSession;
  final VoidCallback? onNewSession;
  final TextEditingController? searchController;
  final FocusNode? searchFocus;
  final bool searching;
  final ValueChanged<String>? onSearchChanged;
  final ValueChanged<String>? onSearchSubmitted;
  final VoidCallback? onClearSearch;
  final VoidCallback? onCancelSearch;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final connected = source?.connected ?? false;
    final reconnecting = (source?.reconnecting ?? false) && !connected;
    return Container(
      height: HtkSize.commandBar,
      color: c.surface,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      child: Row(
        children: [
          HtkGlyph(HtkIcon.logo, size: 19, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text(
            'HTK',
            style: HtkType.bodyMedium.copyWith(
              color: c.textPrimary,
              letterSpacing: 0.6,
            ),
          ),
          const SizedBox(width: HtkSpace.x3),
          SizedBox(height: 16, child: Hairline(axis: Axis.vertical)),
          const SizedBox(width: HtkSpace.x3),
          StatusDot(
            color: reconnecting
                ? c.warn
                : connected
                ? c.signal
                : c.textTertiary,
          ),
          const SizedBox(width: 6),
          Text(
            reconnecting
                ? 'RECONNECTING'
                : connected
                ? 'LIVE'
                : 'OFFLINE',
            style: HtkType.label.copyWith(
              color: reconnecting
                  ? c.warn
                  : connected
                  ? c.signal
                  : c.textTertiary,
            ),
          ),
          if (source?.sessionId != null) ...[
            const SizedBox(width: HtkSpace.x3),
            HtkButton(
              label: source!.sessionLabel,
              kind: HtkButtonKind.quiet,
              onPressed: onOpenSessions,
              trailing: HtkGlyph(
                HtkIcon.chevronRight,
                size: 12,
                color: c.textTertiary,
              ),
            ),
          ],
          if (source?.stateLabel == 'closed') ...[
            const SizedBox(width: HtkSpace.x1),
            Text(
              'closed',
              key: const ValueKey('session-state-closed'),
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ],
          if (connected && source != null) ...[
            const SizedBox(width: HtkSpace.x2),
            if (source!.canControl)
              _SessionIconButton(
                key: const ValueKey('session-stop'),
                icon: HtkIcon.close,
                tooltip: 'Stop session',
                color: c.danger,
                onTap: source!.sessionBusy ? null : onStopSession,
              ),
            const SizedBox(width: 2),
            _SessionIconButton(
              key: const ValueKey('session-new'),
              icon: HtkIcon.play,
              tooltip: 'New session',
              color: c.signal,
              onTap: source!.sessionBusy ? null : onNewSession,
            ),
          ],
          const Spacer(),
          if (capture && searchController != null)
            Container(
              width: 200,
              height: 26,
              padding: const EdgeInsets.symmetric(horizontal: 6),
              decoration: BoxDecoration(
                color: c.canvas,
                border: Border.all(
                  color: searching
                      ? c.signal.withValues(alpha: 0.55)
                      : c.hairline,
                ),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Row(
                children: [
                  HtkGlyph(
                    HtkIcon.search,
                    size: 12,
                    color: searching ? c.signal : c.textTertiary,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: HtkTextField(
                      key: const ValueKey('capture-search'),
                      controller: searchController!,
                      focusNode: searchFocus,
                      placeholder: 'Search URL, headers, trailers…',
                      style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                      padding: EdgeInsets.zero,
                      minHeight: 22,
                      onChanged: onSearchChanged,
                      onSubmitted: onSearchSubmitted,
                      onCancel: onCancelSearch ?? onClearSearch,
                    ),
                  ),
                  if (searching)
                    HtkTooltip(
                      message: 'Clear search',
                      shortcut: 'esc',
                      child: GestureDetector(
                        key: const ValueKey('capture-search-clear'),
                        behavior: HitTestBehavior.opaque,
                        onTap: onClearSearch,
                        child: Padding(
                          padding: const EdgeInsets.all(4),
                          child: HtkGlyph(
                            HtkIcon.close,
                            size: 11,
                            color: c.textSecondary,
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            label: 'System',
            icon: HtkIcon.settings,
            kind: HtkButtonKind.quiet,
            tooltip: 'System setup',
            shortcut: '⌘4',
            onPressed: onOpenSetup,
          ),
          const SizedBox(width: HtkSpace.x2),
          if (source != null && source!.canControl)
            HtkButton(
              label: source!.recording ? 'Pause' : 'Resume',
              icon: source!.recording ? HtkIcon.pause : HtkIcon.play,
              kind: source!.recording
                  ? HtkButtonKind.outline
                  : HtkButtonKind.signal,
              onPressed: source!.recording ? source!.pause : source!.resume,
            ),
          const SizedBox(width: HtkSpace.x2),
          if (capture)
            HtkButton(
              key: ValueKey(follow ? 'follow-on' : 'follow-off'),
              label: 'Follow',
              kind: HtkButtonKind.quiet,
              onPressed: onToggleFollow,
              trailing: StatusDot(color: follow ? c.signal : c.textTertiary),
            ),
          if (capture) const SizedBox(width: HtkSpace.x2),
          if (capture)
            Text(
              searching
                  ? '${source?.searchLoaded ?? 0} of '
                        '${source?.searchTotal ?? 0} matches'
                  : '${source?.rows.length ?? 0} requests',
              style: HtkType.numeric.copyWith(color: c.textSecondary),
            ),
        ],
      ),
    );
  }
}

class _SearchBanner extends StatelessWidget {
  const _SearchBanner({
    required this.query,
    required this.error,
    required this.matches,
    required this.total,
    required this.onClear,
  });

  final String? query;
  final String? error;
  final int matches;
  final int total;
  final VoidCallback onClear;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      height: 30,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      color: c.surface,
      child: Row(
        children: [
          HtkGlyph(HtkIcon.search, size: 12, color: c.textTertiary),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              error ?? 'Search “${query ?? ''}”',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.numeric.copyWith(
                color: error != null ? c.danger : c.textSecondary,
              ),
            ),
          ),
          if (error == null) ...[
            Text(
              '$matches of $total '
              '${total == 1 ? 'match' : 'matches'}',
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
            const SizedBox(width: HtkSpace.x2),
          ],
          HtkButton(
            label: 'Clear',
            kind: HtkButtonKind.quiet,
            onPressed: onClear,
          ),
        ],
      ),
    );
  }
}

/// A compact page-navigation bar above the capture list. Session history also
/// carries a "Go to request #" field so a long session can jump straight to a
/// stored row (older pages load as needed).
class _PagingBar extends StatelessWidget {
  const _PagingBar({
    this.buttonKey,
    required this.busy,
    this.showLoad = true,
    required this.label,
    required this.detail,
    required this.onPressed,
    this.jumpController,
    this.jumpTotal,
    this.onJump,
  });

  final Key? buttonKey;
  final bool busy;
  final bool showLoad;
  final String label;
  final String detail;
  final VoidCallback onPressed;
  final TextEditingController? jumpController;
  final int? jumpTotal;
  final ValueChanged<int>? onJump;

  void _submitJump() {
    final value = int.tryParse(jumpController?.text.trim() ?? '');
    if (value == null || onJump == null) return;
    onJump!(value);
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final total = jumpTotal;
    final showJump = jumpController != null && total != null && onJump != null;
    final detailText = Text(
      detail,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: HtkType.numeric.copyWith(color: c.textTertiary),
    );
    final loadButton = showLoad
        ? HtkButton(
            key: buttonKey,
            label: busy ? 'Loading…' : label,
            kind: HtkButtonKind.quiet,
            onPressed: busy ? null : onPressed,
          )
        : null;
    final jumpControls = showJump
        ? Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                'Go to request #',
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
              const SizedBox(width: 6),
              Container(
                width: 64,
                height: 22,
                decoration: BoxDecoration(
                  color: c.surface,
                  border: Border.all(color: c.hairline),
                  borderRadius: const BorderRadius.all(HtkRadius.control),
                ),
                child: HtkTextField(
                  key: const ValueKey('session-jump'),
                  controller: jumpController!,
                  placeholder: '1',
                  textAlign: TextAlign.right,
                  style: HtkType.numeric.copyWith(color: c.textPrimary),
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  minHeight: 20,
                  onSubmitted: (_) => _submitJump(),
                ),
              ),
              const SizedBox(width: 4),
              HtkButton(
                key: const ValueKey('session-jump-go'),
                label: 'Go',
                kind: HtkButtonKind.quiet,
                onPressed: busy ? null : _submitJump,
              ),
              const SizedBox(width: HtkSpace.x2),
              Text(
                'of $total',
                key: const ValueKey('session-jump-total'),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
            ],
          )
        : null;
    return Container(
      color: c.canvas,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3, vertical: 2),
      // Long sessions get a second row for the jump field so the bar still
      // fits beside the inspector at the 960 px window minimum.
      child: showJump
          ? Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                SizedBox(
                  height: 28,
                  child: Row(
                    children: [
                      Expanded(child: detailText),
                      ?loadButton,
                    ],
                  ),
                ),
                SizedBox(
                  height: 28,
                  child: Row(children: [const Spacer(), jumpControls!]),
                ),
              ],
            )
          : SizedBox(
              height: 28,
              child: Row(
                children: [
                  Expanded(child: detailText),
                  ?loadButton,
                ],
              ),
            ),
    );
  }
}

class _Rail extends StatelessWidget {
  const _Rail({
    required this.selected,
    this.pausedCount = 0,
    this.onSelect,
    this.appearance,
  });

  final _Section selected;
  final int pausedCount;
  final ValueChanged<_Section>? onSelect;
  final AppearanceController? appearance;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final appearance = this.appearance;
    final platform =
        MediaQuery.maybePlatformBrightnessOf(context) ?? Brightness.dark;
    final brightness = appearance?.resolve(platform) ?? platform;
    final nextTheme = brightness == Brightness.dark ? 'light' : 'dark';
    void select(_Section section) => onSelect?.call(section);
    return Container(
      width: HtkSize.rail,
      color: c.surface,
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x2),
      child: Column(
        children: [
          RailButton(
            key: const ValueKey('rail-capture'),
            icon: HtkIcon.globe,
            selected: selected == _Section.capture,
            onTap: () => select(_Section.capture),
            tooltip: 'Capture',
            shortcut: '⌘1',
          ),
          RailButton(
            key: const ValueKey('rail-api'),
            icon: HtkIcon.send,
            selected: selected == _Section.api,
            onTap: () => select(_Section.api),
            tooltip: 'API',
            shortcut: '⌘8',
          ),
          RailButton(
            key: const ValueKey('rail-rules'),
            icon: HtkIcon.rules,
            selected: selected == _Section.rules,
            onTap: () => select(_Section.rules),
            tooltip: 'Rules',
            shortcut: '⌘2',
          ),
          RailButton(
            key: const ValueKey('rail-pause'),
            icon: HtkIcon.pause,
            selected: selected == _Section.paused,
            onTap: () => select(_Section.paused),
            badge: pausedCount,
            badgeKey: const ValueKey('rail-pause-badge'),
            tooltip: 'Paused exchanges',
            shortcut: '⌘3',
          ),
          RailButton(
            key: const ValueKey('rail-system'),
            icon: HtkIcon.certificate,
            selected: selected == _Section.system,
            onTap: () => select(_Section.system),
            tooltip: 'System setup',
            shortcut: '⌘4',
          ),
          const Spacer(),
          RailButton(
            key: const ValueKey('rail-appearance'),
            icon: HtkIcon.contrast,
            onTap: appearance == null
                ? null
                : () => unawaited(appearance.toggle(platform)),
            tooltip: 'Switch to $nextTheme theme',
            shortcut: appearance?.mode.label ?? 'System',
          ),
          RailButton(
            key: const ValueKey('rail-devices'),
            icon: HtkIcon.device,
            selected: selected == _Section.devices,
            onTap: () => select(_Section.devices),
            tooltip: 'Devices',
            shortcut: '⌘5',
          ),
          RailButton(
            key: const ValueKey('rail-settings'),
            icon: HtkIcon.settings,
            selected: selected == _Section.settings,
            onTap: () => select(_Section.settings),
            tooltip: 'Settings',
            shortcut: '⌘6',
          ),
        ],
      ),
    );
  }
}

class _StatusBar extends StatelessWidget {
  const _StatusBar({this.source, this.pauseStatus, this.pauseError});

  final LiveCaptureSource? source;
  final String? pauseStatus;
  final String? pauseError;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final source = this.source;
    final reconnecting =
        (source?.reconnecting ?? false) && !(source?.connected ?? false);
    final state = reconnecting
        ? 'reconnecting'
        : (source?.stateLabel ?? 'disconnected');
    // Recording/paused/closed are visually distinct, matching the session
    // picker: green recording, amber paused/reconnecting, dim closed.
    final stateColor = switch (state) {
      'recording' => c.signal,
      'paused' => c.warn,
      'reconnecting' => c.warn,
      'historical' => c.info,
      _ => c.textTertiary,
    };
    return Container(
      height: HtkSize.statusBar,
      color: c.surface,
      padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
      child: Row(
        children: [
          StatusDot(
            color: reconnecting
                ? c.warn
                : (source?.connected ?? false)
                ? c.signal
                : c.textTertiary,
          ),
          const SizedBox(width: 6),
          Text(
            'daemon 127.0.0.1:8090',
            style: HtkType.numeric.copyWith(color: c.textSecondary),
          ),
          const SizedBox(width: HtkSpace.x3),
          SizedBox(height: 10, child: Hairline(axis: Axis.vertical)),
          const SizedBox(width: HtkSpace.x3),
          StatusDot(color: stateColor),
          const SizedBox(width: 6),
          Text(state, style: HtkType.numeric.copyWith(color: stateColor)),
          if (pauseError != null || pauseStatus != null) ...[
            const SizedBox(width: HtkSpace.x3),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Text(
                pauseError ?? pauseStatus!,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.numeric.copyWith(
                  color: pauseError != null ? c.danger : c.warn,
                ),
              ),
            ),
          ],
          const Spacer(),
          if ((source?.droppedEvents ?? 0) > 0)
            Text(
              'dropped ${source!.droppedEvents}',
              style: HtkType.numeric.copyWith(color: c.warn),
            ),
          const SizedBox(width: HtkSpace.x3),
          Text(
            '${source?.rows.length ?? 0} requests',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
        ],
      ),
    );
  }
}

class _HeaderTable extends StatelessWidget {
  const _HeaderTable({required this.headers});

  final Map<String, String> headers;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    if (headers.isEmpty) {
      return Text(
        'none',
        style: HtkType.dataStyle.copyWith(color: c.textTertiary),
      );
    }
    return HtkSelectableRegion(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          for (final entry in headers.entries)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 2),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 170,
                    child: Text(
                      entry.key,
                      style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                    ),
                  ),
                  Expanded(
                    child: Text(
                      entry.value,
                      style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

/// Overview tab: scalar facts plus copy actions.
///
/// Copy confirms inline with a small "Copied" tag for ~1.5 s; no snackbars.
class _OverviewTab extends StatefulWidget {
  const _OverviewTab({
    required this.exchange,
    this.onSendToApi,
    this.onShare,
    this.onExplain,
    this.onCopyAs,
    this.onCompare,
    this.onContract,
    this.onMock,
    this.onRunPlugin,
    this.onViewPlugin,
    this.onExportPlugin,
    this.onViewJwt,
    this.onOpenCookieJar,
    this.annotation = ExchangeAnnotation.empty,
    this.onSaveAnnotation,
  });

  final CapturedExchange exchange;
  final VoidCallback? onSendToApi;
  final VoidCallback? onShare;
  final VoidCallback? onExplain;
  final VoidCallback? onCopyAs;
  final VoidCallback? onCompare;
  final VoidCallback? onContract;
  final VoidCallback? onMock;
  final VoidCallback? onRunPlugin;
  final VoidCallback? onViewPlugin;
  final VoidCallback? onExportPlugin;
  final ValueChanged<JwtToken>? onViewJwt;
  final VoidCallback? onOpenCookieJar;
  final ExchangeAnnotation annotation;
  final Future<void> Function(String note, List<String> tags)? onSaveAnnotation;

  @override
  State<_OverviewTab> createState() => _OverviewTabState();
}

class _OverviewTabState extends State<_OverviewTab> {
  static const Duration _confirmation = Duration(milliseconds: 1500);

  Timer? _copiedTimer;
  bool _copied = false;

  @override
  void dispose() {
    _copiedTimer?.cancel();
    super.dispose();
  }

  String get _url => capturedUrl(
    host: widget.exchange.host,
    path: widget.exchange.path,
    scheme: widget.exchange.scheme.isEmpty ? null : widget.exchange.scheme,
  );

  Future<void> _copy(String text) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (!mounted) return;
    _copiedTimer?.cancel();
    setState(() => _copied = true);
    _copiedTimer = Timer(_confirmation, () {
      if (mounted) setState(() => _copied = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final exchange = widget.exchange;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          height: 36,
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
          color: c.surface,
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                HtkButton(
                  key: const ValueKey('copy-url'),
                  label: 'Copy URL',
                  icon: HtkIcon.copy,
                  kind: HtkButtonKind.quiet,
                  onPressed: () => unawaited(_copy(_url)),
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('copy-curl'),
                  label: 'Copy as cURL',
                  icon: HtkIcon.copy,
                  kind: HtkButtonKind.quiet,
                  onPressed: () => unawaited(
                    _copy(
                      buildCurlCommand(
                        method: exchange.method,
                        url: _url,
                        headers: exchange.requestHeaders,
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('copy-as'),
                  label: 'Copy as…',
                  icon: HtkIcon.copy,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onCopyAs,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('explain-exchange'),
                  label: 'Explain',
                  icon: HtkIcon.search,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onExplain,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('response-compare'),
                  label: 'Compare',
                  icon: HtkIcon.rules,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onCompare,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('openapi-contract'),
                  label: 'Contract',
                  icon: HtkIcon.certificate,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onContract,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('mock-response'),
                  label: 'Mock',
                  icon: HtkIcon.rules,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onMock,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('run-plugin'),
                  label: 'Run plugin',
                  icon: HtkIcon.play,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onRunPlugin,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('view-plugin'),
                  label: 'View with plugin',
                  icon: HtkIcon.search,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onViewPlugin,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('export-plugin'),
                  label: 'Export with plugin',
                  icon: HtkIcon.download,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onExportPlugin,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('api-send-captured'),
                  label: 'Send to API',
                  icon: HtkIcon.send,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onSendToApi,
                ),
                const SizedBox(width: HtkSpace.x2),
                HtkButton(
                  key: const ValueKey('share-report'),
                  label: 'Share report',
                  icon: HtkIcon.certificate,
                  kind: HtkButtonKind.quiet,
                  onPressed: widget.onShare,
                ),
                const SizedBox(width: HtkSpace.x2),
                if (_copied) _HeaderTag(label: 'Copied', color: c.signal),
              ],
            ),
          ),
        ),
        const Hairline(),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.all(HtkSpace.x3),
            children: [
              _KeyValueList(
                entries: [
                  ('Method', exchange.method),
                  // Shown with the same inferred scheme Copy URL uses.
                  ('URL', _url),
                  ('Status', '${exchange.status}'),
                  ('Protocol', exchange.protocol),
                  if (exchange.parentExchangeId.isNotEmpty)
                    ('Pushed by', exchange.parentExchangeId),
                  ('Duration', '${exchange.durationMs} ms'),
                  ('Size', exchange.size),
                ],
              ),
              const SizedBox(height: HtkSpace.x4),
              _TimelineSection(exchange: exchange),
              const SizedBox(height: HtkSpace.x3),
              _DiagnosisSection(exchange: exchange),
              if (_hasSessionDetails(exchange)) ...[
                const SizedBox(height: HtkSpace.x3),
                _SessionSection(
                  exchange: exchange,
                  onViewJwt: widget.onViewJwt,
                  onOpenCookieJar: widget.onOpenCookieJar,
                ),
              ],
              const SizedBox(height: HtkSpace.x3),
              _NotesSection(
                key: ValueKey('notes-${exchange.id}'),
                annotation: widget.annotation,
                onSave: widget.onSaveAnnotation,
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _KeyValueList extends StatelessWidget {
  const _KeyValueList({required this.entries});

  final List<(String, String)> entries;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return HtkSelectableRegion(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final (key, value) in entries)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 3),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 90,
                    child: Text(
                      key,
                      style: HtkType.label.copyWith(color: c.textTertiary),
                    ),
                  ),
                  Expanded(
                    child: Text(
                      value,
                      style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _TimelineSection extends StatelessWidget {
  const _TimelineSection({required this.exchange});

  final CapturedExchange exchange;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final segments = timelineSegments(exchange);
    return _OverviewCard(
      title: 'Timeline',
      trailing: Text(
        '${exchange.durationMs} ms total',
        style: HtkType.numeric.copyWith(color: c.textTertiary),
      ),
      child: segments.isEmpty
          ? Text(
              'No timing captured for this exchange.',
              style: HtkType.body.copyWith(color: c.textTertiary),
            )
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                ClipRRect(
                  borderRadius: const BorderRadius.all(HtkRadius.control),
                  child: SizedBox(
                    height: 12,
                    child: Row(
                      children: [
                        for (final segment in segments)
                          Expanded(
                            flex: segment.ms.clamp(1, 1 << 20),
                            child: Container(
                              color: _phaseColor(c, segment.phase),
                              alignment: Alignment.center,
                              child: segment.ms / exchange.durationMs > 0.12
                                  ? Text(
                                      '${segment.ms}',
                                      style: HtkType.pill.copyWith(
                                        color: c.canvas,
                                        fontSize: 8,
                                      ),
                                    )
                                  : null,
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: HtkSpace.x2),
                Wrap(
                  spacing: HtkSpace.x3,
                  runSpacing: 4,
                  children: [
                    for (final segment in segments)
                      Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Container(
                            width: 7,
                            height: 7,
                            decoration: BoxDecoration(
                              color: _phaseColor(c, segment.phase),
                              shape: BoxShape.circle,
                            ),
                          ),
                          const SizedBox(width: 4),
                          Text(
                            '${segment.label} ${segment.ms} ms',
                            style: HtkType.label.copyWith(
                              color: c.textSecondary,
                            ),
                          ),
                        ],
                      ),
                  ],
                ),
              ],
            ),
    );
  }

  static Color _phaseColor(HtkPalette c, TimelinePhase phase) =>
      switch (phase) {
        TimelinePhase.dns => c.info,
        TimelinePhase.connect => c.warn,
        TimelinePhase.tls => c.signal,
        TimelinePhase.ttfb => c.signal.withValues(alpha: 0.65),
        TimelinePhase.download => c.textTertiary,
        TimelinePhase.total => c.info,
      };
}

class _DiagnosisSection extends StatelessWidget {
  const _DiagnosisSection({required this.exchange});

  final CapturedExchange exchange;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final findings = diagnoseExchange(exchange);
    return _OverviewCard(
      title: 'Diagnosis',
      trailing: findings.isEmpty
          ? null
          : Text(
              '${findings.length}',
              style: HtkType.numeric.copyWith(
                color:
                    findings.any(
                      (finding) => finding.severity == FindingSeverity.error,
                    )
                    ? c.danger
                    : c.warn,
              ),
            ),
      child: findings.isEmpty
          ? Text(
              'No obvious issues detected from the captured status, headers '
              'and body.',
              style: HtkType.body.copyWith(color: c.textTertiary),
            )
          : HtkSelectableRegion(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final finding in findings)
                    Padding(
                      padding: const EdgeInsets.only(bottom: HtkSpace.x2),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Container(
                            width: 7,
                            height: 7,
                            margin: const EdgeInsets.only(top: 5),
                            decoration: BoxDecoration(
                              color: switch (finding.severity) {
                                FindingSeverity.info => c.info,
                                FindingSeverity.warning => c.warn,
                                FindingSeverity.error => c.danger,
                              },
                              shape: BoxShape.circle,
                            ),
                          ),
                          const SizedBox(width: HtkSpace.x2),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  finding.title,
                                  style: HtkType.bodyMedium.copyWith(
                                    color: c.textPrimary,
                                  ),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  finding.detail,
                                  style: HtkType.body.copyWith(
                                    color: c.textSecondary,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                ],
              ),
            ),
    );
  }
}

bool _hasSessionDetails(CapturedExchange exchange) =>
    jwtFromHeaders(exchange.requestHeaders) != null ||
    requestCookies(exchange.requestHeaders).isNotEmpty ||
    responseCookies(exchange.responseHeaders).isNotEmpty;

class _SessionSection extends StatelessWidget {
  const _SessionSection({
    required this.exchange,
    this.onViewJwt,
    this.onOpenCookieJar,
  });

  final CapturedExchange exchange;
  final ValueChanged<JwtToken>? onViewJwt;
  final VoidCallback? onOpenCookieJar;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final token = jwtFromHeaders(exchange.requestHeaders);
    final request = requestCookies(exchange.requestHeaders);
    final response = responseCookies(exchange.responseHeaders);
    final now = DateTime.now();
    return _OverviewCard(
      title: 'Session',
      trailing: HtkButton(
        key: const ValueKey('session-cookie-jar'),
        label: 'Cookie jar',
        icon: HtkIcon.globe,
        kind: HtkButtonKind.quiet,
        onPressed: onOpenCookieJar,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (token != null) ...[
            Row(
              children: [
                Text(
                  'JWT',
                  style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                ),
                const SizedBox(width: HtkSpace.x2),
                Text(
                  token.algorithm ?? 'unknown alg',
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
                const SizedBox(width: HtkSpace.x2),
                Text(
                  token.expiryLabel(now),
                  style: HtkType.label.copyWith(
                    color: token.validityAt(now) == JwtValidity.expired
                        ? c.danger
                        : token.validityAt(now) == JwtValidity.notYetValid
                        ? c.warn
                        : c.signal,
                  ),
                ),
                const Spacer(),
                HtkButton(
                  key: const ValueKey('jwt-view'),
                  label: 'View',
                  icon: HtkIcon.certificate,
                  kind: HtkButtonKind.quiet,
                  onPressed: onViewJwt == null ? null : () => onViewJwt!(token),
                ),
              ],
            ),
            if (token.issuer != null || token.subject != null)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  [
                    if (token.issuer != null) 'iss ${token.issuer}',
                    if (token.subject != null) 'sub ${token.subject}',
                  ].join(' · '),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.dataStyle.copyWith(
                    color: c.textTertiary,
                    fontSize: 11,
                  ),
                ),
              ),
            if (token.scopes.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  token.scopes.join(' '),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.label.copyWith(color: c.textSecondary),
                ),
              ),
          ],
          if (request.isNotEmpty) ...[
            const SizedBox(height: HtkSpace.x3),
            Text(
              'Request cookies',
              style: HtkType.label.copyWith(color: c.textTertiary),
            ),
            for (final cookie in request)
              _CookieLine(cookie: cookie, color: c.textPrimary),
          ],
          if (response.isNotEmpty) ...[
            const SizedBox(height: HtkSpace.x3),
            Text(
              'Response cookies',
              style: HtkType.label.copyWith(color: c.textTertiary),
            ),
            for (final cookie in response)
              _CookieLine(
                cookie: cookie,
                color: cookie.expired ? c.danger : c.textPrimary,
              ),
          ],
        ],
      ),
    );
  }
}

class _NotesSection extends StatefulWidget {
  const _NotesSection({super.key, required this.annotation, this.onSave});

  final ExchangeAnnotation annotation;
  final Future<void> Function(String note, List<String> tags)? onSave;

  @override
  State<_NotesSection> createState() => _NotesSectionState();
}

class _NotesSectionState extends State<_NotesSection> {
  late final TextEditingController _note = TextEditingController(
    text: widget.annotation.note,
  );
  late final TextEditingController _tags = TextEditingController(
    text: widget.annotation.tags.join(', '),
  );
  bool _saving = false;
  String? _status;
  bool _error = false;

  @override
  void didUpdateWidget(_NotesSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.annotation.note != oldWidget.annotation.note &&
        _note.text != widget.annotation.note) {
      _note.text = widget.annotation.note;
    }
    final tags = widget.annotation.tags.join(', ');
    if (tags != oldWidget.annotation.tags.join(', ') && _tags.text != tags) {
      _tags.text = tags;
    }
  }

  @override
  void dispose() {
    _note.dispose();
    _tags.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final save = widget.onSave;
    if (save == null || _saving) return;
    setState(() {
      _saving = true;
      _status = null;
      _error = false;
    });
    try {
      await save(_note.text, parseTags(_tags.text));
      if (!mounted) return;
      setState(() => _status = 'Saved');
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _status = 'Could not save: $error';
        _error = true;
      });
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return _OverviewCard(
      title: 'Notes & tags',
      trailing: _status == null
          ? null
          : Text(
              _status!,
              style: HtkType.label.copyWith(
                color: _error ? c.danger : c.signal,
              ),
            ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          HtkTextField(
            key: const ValueKey('notes-note'),
            controller: _note,
            placeholder: 'Why is this request interesting?',
            maxLines: 3,
            minHeight: 58,
            style: HtkType.body.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: HtkSpace.x2),
          HtkTextField(
            key: const ValueKey('notes-tags'),
            controller: _tags,
            placeholder: 'Tags: bug, auth, flaky',
            style: HtkType.body.copyWith(color: c.textPrimary),
          ),
          const SizedBox(height: HtkSpace.x2),
          Align(
            alignment: Alignment.centerLeft,
            child: HtkButton(
              key: const ValueKey('notes-save'),
              label: _saving ? 'Saving…' : 'Save notes',
              icon: HtkIcon.edit,
              kind: HtkButtonKind.outline,
              onPressed: _saving || widget.onSave == null ? null : _save,
            ),
          ),
        ],
      ),
    );
  }
}

class _CookieLine extends StatelessWidget {
  const _CookieLine({required this.cookie, required this.color});

  final SessionCookie cookie;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final value = cookie.value.length > 36
        ? '${cookie.value.substring(0, 36)}…'
        : cookie.value;
    return Padding(
      padding: const EdgeInsets.only(top: 3),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 120,
            child: Text(
              cookie.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.dataStyle.copyWith(color: color, fontSize: 11),
            ),
          ),
          Expanded(
            child: Text(
              value.isEmpty ? '(empty)' : value,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.dataStyle.copyWith(
                color: c.textSecondary,
                fontSize: 11,
              ),
            ),
          ),
          if (cookie.flags.isNotEmpty) ...[
            const SizedBox(width: HtkSpace.x2),
            Flexible(
              child: Text(
                cookie.flags.join(' · '),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.label.copyWith(color: c.textTertiary),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _OverviewCard extends StatelessWidget {
  const _OverviewCard({
    required this.title,
    required this.child,
    this.trailing,
  });

  final String title;
  final Widget child;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.all(HtkSpace.x3),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Text(
                title,
                style: HtkType.label.copyWith(color: c.textSecondary),
              ),
              const Spacer(),
              ?trailing,
            ],
          ),
          const SizedBox(height: HtkSpace.x2),
          child,
        ],
      ),
    );
  }
}

class _EmptyState extends StatelessWidget {
  const _EmptyState({required this.title, required this.detail, this.action});

  final String title;
  final String detail;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(HtkSpace.x5),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              title,
              style: HtkType.title.copyWith(color: c.textPrimary),
              textAlign: TextAlign.center,
            ),
            if (detail.isNotEmpty) ...[
              const SizedBox(height: HtkSpace.x2),
              Text(
                detail,
                style: HtkType.dataStyle.copyWith(color: c.textTertiary),
                textAlign: TextAlign.center,
              ),
            ],
            if (action != null) ...[
              const SizedBox(height: HtkSpace.x3),
              action!,
            ],
          ],
        ),
      ),
    );
  }
}

/// A small pill in the Body tab's Request/Response and View/Edit switches.
class _BodySegmentTab extends StatefulWidget {
  const _BodySegmentTab({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  State<_BodySegmentTab> createState() => _BodySegmentTabState();
}

class _BodySegmentTabState extends State<_BodySegmentTab> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final accent = widget.selected
        ? c.signal
        : _hovered
        ? c.textSecondary
        : c.textTertiary;
    return MouseRegion(
      cursor: SystemMouseCursors.click,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        onTap: widget.onTap,
        child: Container(
          height: 24,
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
          decoration: BoxDecoration(
            color: widget.selected
                ? c.signal.withValues(alpha: 0.12)
                : const Color(0x00000000),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: Center(
            child: Text(
              widget.label,
              style: HtkType.pill.copyWith(color: accent),
            ),
          ),
        ),
      ),
    );
  }
}

class _SetupOverlay extends StatelessWidget {
  const _SetupOverlay({
    super.key,
    required this.service,
    required this.proxy,
    required this.trusted,
    required this.daemon,
    required this.busy,
    required this.error,
    required this.onToggleProxy,
    required this.onToggleTrust,
    required this.onRefresh,
    required this.onClose,
    this.embedded = false,
    this.restartBusy = false,
    this.restartStatus,
    this.restartError,
    this.onRestartDaemon,
  });

  final String? service;
  final ProxyStatus? proxy;
  final bool? trusted;
  final DaemonStatus? daemon;
  final bool busy;
  final String? error;
  final VoidCallback onToggleProxy;
  final VoidCallback onToggleTrust;
  final VoidCallback onRefresh;
  final VoidCallback onClose;

  /// Fills the content area as the System page instead of a modal dialog.
  final bool embedded;

  /// Restart is a supervisor operation owned by the screen; the System page
  /// only renders its state.
  final bool restartBusy;
  final String? restartStatus;
  final String? restartError;
  final VoidCallback? onRestartDaemon;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final proxyOn =
        daemon != null &&
        (proxy?.matches(daemon!.proxyHost, daemon!.proxyPort) ?? false);
    final target = daemon == null
        ? 'daemon not connected'
        : '${daemon!.proxyHost}:${daemon!.proxyPort}';
    final caPath = daemon?.caPath ?? 'CA path unavailable';

    final body = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _SetupRow(
          title: 'Daemon process',
          value: target,
          status: restartBusy
              ? 'Restarting'
              : daemon == null
              ? 'Offline'
              : 'Running',
          statusColor: restartBusy
              ? c.warn
              : daemon == null
              ? c.textTertiary
              : c.signal,
          action: HtkButton(
            key: const ValueKey('system-restart-daemon'),
            label: restartBusy ? 'Restarting…' : 'Restart daemon',
            icon: HtkIcon.replay,
            kind: HtkButtonKind.outline,
            onPressed: restartBusy ? null : onRestartDaemon,
          ),
        ),
        if (restartStatus != null) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            restartStatus!,
            key: const ValueKey('system-restart-status'),
            style: HtkType.numeric.copyWith(
              color: restartError == null ? c.textSecondary : c.danger,
            ),
          ),
        ],
        const SizedBox(height: HtkSpace.x4),
        _SetupRow(
          title: 'System proxy',
          value: service == null
              ? 'No active network service found'
              : '$service · $target',
          status: proxyOn ? 'On' : 'Off',
          statusColor: proxyOn ? c.signal : c.textTertiary,
          action: HtkButton(
            label: proxyOn ? 'Disable' : 'Enable',
            icon: proxyOn ? HtkIcon.close : HtkIcon.globe,
            kind: proxyOn ? HtkButtonKind.outline : HtkButtonKind.signal,
            onPressed: busy || service == null || daemon == null
                ? null
                : onToggleProxy,
          ),
        ),
        const SizedBox(height: HtkSpace.x4),
        _SetupRow(
          title: 'HTTPS certificate',
          value: caPath,
          status: trusted == true ? 'Trusted' : 'Not trusted',
          statusColor: trusted == true ? c.signal : c.textTertiary,
          action: HtkButton(
            label: trusted == true ? 'Remove trust' : 'Trust CA',
            icon: trusted == true ? HtkIcon.close : HtkIcon.certificate,
            kind: trusted == true
                ? HtkButtonKind.outline
                : HtkButtonKind.signal,
            onPressed: busy ? null : onToggleTrust,
          ),
        ),
        if (busy) ...[
          const SizedBox(height: HtkSpace.x3),
          Text(
            _systemBusyLabel,
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
        ],
        if (error != null) ...[
          const SizedBox(height: HtkSpace.x3),
          Text(error!, style: HtkType.dataStyle.copyWith(color: c.danger)),
        ],
        const SizedBox(height: HtkSpace.x4),
        Row(
          children: [
            Expanded(
              child: Text(
                _systemTrustNote,
                style: HtkType.body.copyWith(color: c.textTertiary),
              ),
            ),
            const SizedBox(width: HtkSpace.x2),
            HtkButton(
              label: 'Refresh',
              icon: HtkIcon.replay,
              kind: HtkButtonKind.quiet,
              onPressed: busy ? null : onRefresh,
            ),
          ],
        ),
      ],
    );

    if (embedded) {
      return ColoredBox(
        color: c.canvas,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: HtkSpace.x3,
                vertical: HtkSpace.x2,
              ),
              child: Row(
                children: [
                  const HtkLabel('System integration'),
                  const SizedBox(width: HtkSpace.x2),
                  Expanded(
                    child: Text(
                      'Route this PC through the proxy and trust the capture CA',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ),
                  HtkButton(
                    key: const ValueKey('system-back'),
                    label: 'Back to capture',
                    kind: HtkButtonKind.quiet,
                    onPressed: onClose,
                  ),
                ],
              ),
            ),
            const Hairline(),
            Expanded(
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(HtkSpace.x5),
                child: Align(
                  alignment: Alignment.topLeft,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 720),
                    child: body,
                  ),
                ),
              ),
            ),
          ],
        ),
      );
    }

    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: onClose,
            child: const ColoredBox(color: Color(0x8C000000)),
          ),
        ),
        Center(
          child: Container(
            width: 480,
            padding: const EdgeInsets.all(HtkSpace.x5),
            decoration: BoxDecoration(
              color: c.overlay,
              borderRadius: const BorderRadius.all(HtkRadius.panel),
              border: Border.all(color: c.hairline),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    const HtkLabel('System integration'),
                    const Spacer(),
                    RailButton(
                      icon: HtkIcon.close,
                      onTap: onClose,
                      tooltip: 'Close',
                    ),
                  ],
                ),
                const SizedBox(height: HtkSpace.x3),
                const Hairline(),
                const SizedBox(height: HtkSpace.x4),
                body,
              ],
            ),
          ),
        ),
      ],
    );
  }
}

String get _systemBusyLabel {
  if (Platform.isMacOS) return 'Waiting for macOS authorisation…';
  if (Platform.isWindows) return 'Waiting for Windows confirmation…';
  return 'Waiting for authorisation…';
}

String get _systemTrustNote {
  if (Platform.isWindows) {
    return 'Proxy changes apply to the current Windows user. Trusting the CA '
        'shows the Windows Security Warning for the current user store.';
  }
  return 'Proxy changes ask for administrator; certificate trust applies to your user.';
}

class _SetupRow extends StatelessWidget {
  const _SetupRow({
    required this.title,
    required this.value,
    required this.status,
    required this.statusColor,
    required this.action,
  });

  final String title;
  final String value;
  final String status;
  final Color statusColor;
  final Widget action;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Text(
              title,
              style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
            ),
            const Spacer(),
            StatusDot(color: statusColor),
            const SizedBox(width: 6),
            Text(status, style: HtkType.numeric.copyWith(color: statusColor)),
          ],
        ),
        const SizedBox(height: 4),
        Text(
          value,
          style: HtkType.dataStyle.copyWith(color: c.textTertiary),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        const SizedBox(height: HtkSpace.x2),
        Align(alignment: Alignment.centerLeft, child: action),
      ],
    );
  }
}

/// Header shared by the simple rail pages (Devices, Settings).
class _SectionHeader extends StatelessWidget {
  const _SectionHeader({
    required this.title,
    required this.subtitle,
    required this.icon,
  });

  final String title;
  final String subtitle;
  final HtkIcon icon;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      color: c.surface,
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x2,
      ),
      child: Row(
        children: [
          HtkGlyph(icon, size: 15, color: c.signal),
          const SizedBox(width: HtkSpace.x2),
          Text(title, style: HtkType.bodyMedium.copyWith(color: c.textPrimary)),
          const SizedBox(width: HtkSpace.x2),
          Expanded(
            child: Text(
              subtitle,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ),
        ],
      ),
    );
  }
}

/// Settings page: editable daemon settings persisted by the daemon plus
/// read-only daemon/local paths. Saving only writes the config document; the
/// daemon applies it on the next restart.
class _SettingsPage extends StatefulWidget {
  const _SettingsPage({
    required this.proxyHost,
    required this.proxyPort,
    required this.h3Address,
    required this.caPath,
    required this.viewsPath,
    required this.pluginStore,
    required this.connected,
    required this.client,
    required this.shell,
    required this.daemonVersion,
    required this.daemonManaged,
    required this.daemonPid,
    required this.appearance,
    this.buildDiagnostics,
    this.diagnosticsDirectory,
    this.restartBusy = false,
    this.restartStatus,
    this.restartError,
    this.onRestartDaemon,
  });

  final String? proxyHost;
  final int? proxyPort;
  final String? h3Address;
  final String? caPath;
  final String viewsPath;
  final PluginStore pluginStore;
  final bool connected;
  final CaptureClient? client;
  final AppShell shell;
  final String? daemonVersion;
  final bool daemonManaged;
  final int? daemonPid;
  final AppearanceController appearance;

  /// Builds a redacted report on demand; null in embedded previews.
  final Future<DiagnosticsReport> Function()? buildDiagnostics;

  /// Where **Export diagnostics** writes; defaults to `~/Downloads`.
  final String? diagnosticsDirectory;

  final bool restartBusy;
  final String? restartStatus;
  final String? restartError;
  final VoidCallback? onRestartDaemon;

  @override
  State<_SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<_SettingsPage> {
  final _maxSessions = TextEditingController();
  final _maxSessionExchanges = TextEditingController();
  final _maxFramePayloadBytes = TextEditingController();
  final _maxExchangePayloadBytes = TextEditingController();
  final _pauseTimeoutSecs = TextEditingController();
  final _pauseBodyLimitBytes = TextEditingController();
  final _h3Listen = TextEditingController();
  final _upstreamCas = TextEditingController();
  final _maxBodyBytes = TextEditingController();
  final _aiBaseUrl = TextEditingController();
  final _aiModel = TextEditingController();
  final _aiKey = TextEditingController();
  final _teamRelayUrl = TextEditingController();
  final _teamToken = TextEditingController();
  bool _aiEnabled = false;
  bool _aiKeyStored = false;
  bool _aiLoading = false;
  bool _aiSaving = false;
  String? _aiStatus;
  String? _aiError;
  late final AiAssistSettingsStore _aiStore;
  bool _teamEnabled = false;
  bool _teamTokenStored = false;
  bool _teamLoading = false;
  bool _teamSaving = false;
  String? _teamStatus;
  String? _teamError;
  late final TeamShareSettingsStore _teamStore;
  bool _h3Svcb = true;
  bool _h3ZeroRtt = true;
  bool _h3Push = true;
  bool _loading = false;
  bool _saving = false;
  bool _diagnosticsBusy = false;
  String? _error;
  String? _status;
  String? _diagnosticsStatus;
  String? _diagnosticsError;

  @override
  void initState() {
    super.initState();
    _apply(AppSettings.defaults);
    _aiStore = AiAssistSettingsStore(
      secrets: widget.shell.canStoreSecrets
          ? KeychainSecretStore(widget.shell)
          : MemorySecretStore(),
    );
    _teamStore = TeamShareSettingsStore(
      secrets: widget.shell.canStoreSecrets
          ? KeychainSecretStore(widget.shell)
          : MemorySecretStore(),
    );
    widget.shell.addListener(_onShellChanged);
    unawaited(widget.shell.refresh());
    unawaited(_load());
    unawaited(_loadAi());
    unawaited(_loadTeamShare());
  }

  void _onShellChanged() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.shell.removeListener(_onShellChanged);
    for (final controller in [
      _maxSessions,
      _maxSessionExchanges,
      _maxFramePayloadBytes,
      _maxExchangePayloadBytes,
      _pauseTimeoutSecs,
      _pauseBodyLimitBytes,
      _h3Listen,
      _upstreamCas,
      _maxBodyBytes,
      _aiBaseUrl,
      _aiModel,
      _aiKey,
      _teamRelayUrl,
      _teamToken,
    ]) {
      controller.dispose();
    }
    super.dispose();
  }

  void _apply(AppSettings settings) {
    _maxSessions.text = '${settings.maxSessions}';
    _maxSessionExchanges.text = '${settings.maxSessionExchanges}';
    _maxFramePayloadBytes.text = '${settings.maxFramePayloadBytes}';
    _maxExchangePayloadBytes.text = '${settings.maxExchangePayloadBytes}';
    _pauseTimeoutSecs.text = '${settings.pauseTimeoutSecs}';
    _pauseBodyLimitBytes.text = '${settings.pauseBodyLimitBytes}';
    _h3Listen.text = settings.h3Listen;
    _h3Svcb = settings.h3Svcb;
    _h3ZeroRtt = settings.h3ZeroRtt;
    _h3Push = settings.h3Push;
    _upstreamCas.text = settings.upstreamCas.join('\n');
    _maxBodyBytes.text = '${settings.maxBodyBytes}';
  }

  Future<void> _load() async {
    final client = widget.client;
    if (client == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final parsed = AppSettings.parse(await client.getSettings());
      if (!mounted) return;
      if (parsed == null) throw const FormatException('invalid settings JSON');
      setState(() {
        _apply(parsed);
        _loading = false;
        _status = null;
      });
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = 'Could not load settings: $exception';
      });
    }
  }

  Future<void> _loadAi() async {
    setState(() {
      _aiLoading = true;
      _aiError = null;
    });
    try {
      final settings = await _aiStore.load();
      final key = await _aiStore.readKey();
      if (!mounted) return;
      setState(() {
        _aiBaseUrl.text = settings.baseUrl;
        _aiModel.text = settings.model;
        _aiEnabled = settings.enabled;
        _aiKeyStored = key != null && key.trim().isNotEmpty;
        _aiKey.text = '';
        _aiLoading = false;
        _aiStatus = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _aiLoading = false;
        _aiError = 'Could not load AI settings: $error';
      });
    }
  }

  Future<void> _saveAi() async {
    if (_aiSaving) return;
    final settings = AiAssistSettings(
      enabled: _aiEnabled,
      baseUrl: _aiBaseUrl.text.trim(),
      model: _aiModel.text.trim(),
    );
    final problem = settings.validate();
    if (problem != null) {
      setState(() {
        _aiError = problem;
        _aiStatus = null;
      });
      return;
    }
    setState(() {
      _aiSaving = true;
      _aiError = null;
      _aiStatus = null;
    });
    try {
      await _aiStore.save(settings);
      final key = _aiKey.text.trim();
      var stored = _aiKeyStored;
      if (key.isNotEmpty) {
        stored = await _aiStore.writeKey(key);
        if (!stored) {
          throw FormatException(
            'The $credentialStoreLabel did not accept the API key.',
          );
        }
      }
      if (!mounted) return;
      setState(() {
        _aiSaving = false;
        _aiKeyStored = stored;
        _aiKey.text = '';
        _aiStatus = 'AI settings saved.';
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _aiSaving = false;
        _aiError = 'Could not save AI settings: $error';
      });
    }
  }

  Future<void> _clearAiKey() async {
    try {
      await _aiStore.clearKey();
      if (!mounted) return;
      setState(() {
        _aiKeyStored = false;
        _aiKey.text = '';
        _aiStatus = 'API key removed.';
        _aiError = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() => _aiError = 'Could not remove the API key: $error');
    }
  }

  Future<void> _loadTeamShare() async {
    setState(() {
      _teamLoading = true;
      _teamError = null;
    });
    try {
      final settings = await _teamStore.load();
      final token = await _teamStore.readToken();
      if (!mounted) return;
      setState(() {
        _teamRelayUrl.text = settings.relayUrl;
        _teamEnabled = settings.enabled;
        _teamTokenStored = token != null && token.trim().isNotEmpty;
        _teamToken.text = '';
        _teamLoading = false;
        _teamStatus = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _teamLoading = false;
        _teamError = 'Could not load team sharing settings: $error';
      });
    }
  }

  Future<void> _saveTeamShare() async {
    if (_teamSaving) return;
    final settings = TeamShareSettings(
      enabled: _teamEnabled,
      relayUrl: normalizeTeamRelayUrl(_teamRelayUrl.text),
    );
    final problem = settings.validate();
    if (problem != null) {
      setState(() {
        _teamError = problem;
        _teamStatus = null;
      });
      return;
    }
    setState(() {
      _teamSaving = true;
      _teamError = null;
      _teamStatus = null;
    });
    try {
      await _teamStore.save(settings);
      final token = _teamToken.text.trim();
      var stored = _teamTokenStored;
      if (token.isNotEmpty) {
        stored = await _teamStore.writeToken(token);
        if (!stored) {
          throw FormatException(
            'The $credentialStoreLabel did not accept the team sharing token.',
          );
        }
      }
      if (!mounted) return;
      setState(() {
        _teamSaving = false;
        _teamRelayUrl.text = settings.relayUrl;
        _teamTokenStored = stored;
        _teamToken.text = '';
        _teamStatus = 'Team sharing settings saved.';
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _teamSaving = false;
        _teamError = 'Could not save team sharing settings: $error';
      });
    }
  }

  Future<void> _clearTeamToken() async {
    try {
      await _teamStore.clearToken();
      if (!mounted) return;
      setState(() {
        _teamTokenStored = false;
        _teamToken.text = '';
        _teamStatus = 'Team sharing token removed.';
        _teamError = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(
        () => _teamError = 'Could not remove the team sharing token: $error',
      );
    }
  }

  /// Copy a redacted report to the clipboard. File reads happen before the
  /// status update, never during build.
  Future<void> _copyDiagnostics() async {
    final build = widget.buildDiagnostics;
    if (build == null || _diagnosticsBusy) return;
    setState(() {
      _diagnosticsBusy = true;
      _diagnosticsStatus = null;
      _diagnosticsError = null;
    });
    try {
      final report = await build();
      final text = await report.render();
      await Clipboard.setData(ClipboardData(text: text));
      if (!mounted) return;
      setState(() {
        _diagnosticsBusy = false;
        _diagnosticsStatus = 'Diagnostics copied to the clipboard.';
      });
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _diagnosticsBusy = false;
        _diagnosticsError = 'Could not copy diagnostics: $exception';
      });
    }
  }

  /// Write the redacted report next to the user's other HTK exports.
  Future<void> _exportDiagnostics() async {
    final build = widget.buildDiagnostics;
    if (build == null || _diagnosticsBusy) return;
    setState(() {
      _diagnosticsBusy = true;
      _diagnosticsStatus = null;
      _diagnosticsError = null;
    });
    try {
      final report = await build();
      final text = await report.render();
      final path = await writeDiagnosticsFile(
        directory: widget.diagnosticsDirectory ?? defaultDiagnosticsDirectory(),
        generatedAt: report.generatedAt,
        text: text,
      );
      if (!mounted) return;
      setState(() {
        _diagnosticsBusy = false;
        _diagnosticsStatus = 'Saved $path';
      });
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _diagnosticsBusy = false;
        _diagnosticsError = 'Could not export diagnostics: $exception';
      });
    }
  }

  Future<void> _save() async {
    final client = widget.client;
    if (client == null) return;
    int? read(TextEditingController controller) =>
        int.tryParse(controller.text.trim());
    final maxSessions = read(_maxSessions);
    final maxSessionExchanges = read(_maxSessionExchanges);
    final maxFramePayloadBytes = read(_maxFramePayloadBytes);
    final maxExchangePayloadBytes = read(_maxExchangePayloadBytes);
    final pauseTimeoutSecs = read(_pauseTimeoutSecs);
    final pauseBodyLimitBytes = read(_pauseBodyLimitBytes);
    final maxBodyBytes = read(_maxBodyBytes);
    if (maxSessions == null ||
        maxSessionExchanges == null ||
        maxFramePayloadBytes == null ||
        maxExchangePayloadBytes == null ||
        pauseTimeoutSecs == null ||
        pauseBodyLimitBytes == null ||
        maxBodyBytes == null) {
      setState(() {
        _error = 'Every numeric setting must be a whole number';
        _status = null;
      });
      return;
    }

    final next = AppSettings(
      maxSessions: maxSessions,
      maxSessionExchanges: maxSessionExchanges,
      maxFramePayloadBytes: maxFramePayloadBytes,
      maxExchangePayloadBytes: maxExchangePayloadBytes,
      pauseTimeoutSecs: pauseTimeoutSecs,
      pauseBodyLimitBytes: pauseBodyLimitBytes,
      h3Listen: _h3Listen.text.trim(),
      h3Svcb: _h3Svcb,
      h3ZeroRtt: _h3ZeroRtt,
      h3Push: _h3Push,
      upstreamCas: [
        for (final line in _upstreamCas.text.split(RegExp(r'[\n,]')))
          if (line.trim().isNotEmpty) line.trim(),
      ],
      maxBodyBytes: maxBodyBytes,
    );
    final problem = next.validate();
    if (problem != null) {
      setState(() {
        _error = problem;
        _status = null;
      });
      return;
    }

    setState(() {
      _saving = true;
      _error = null;
      _status = null;
    });
    try {
      final saved = AppSettings.parse(await client.setSettings(next.encode()));
      if (!mounted) return;
      setState(() {
        if (saved != null) _apply(saved);
        _saving = false;
        _status = 'Saved. Restart the daemon to apply these values.';
      });
    } catch (exception) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = 'Could not save settings: $exception';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final shell = widget.shell;
    final shellState = shell.state;
    final endpoint = widget.proxyHost == null || widget.proxyHost!.isEmpty
        ? 'Not connected'
        : '${widget.proxyHost}:${widget.proxyPort ?? 0}';
    final h3Endpoint = widget.h3Address == null || widget.h3Address!.isEmpty
        ? 'Disabled'
        : widget.h3Address!;
    final editable = widget.client != null;
    return ColoredBox(
      key: const ValueKey('settings-page'),
      color: c.canvas,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const _SectionHeader(
            title: 'Settings',
            subtitle: 'Daemon defaults and local paths · restart required',
            icon: HtkIcon.settings,
          ),
          const Hairline(),
          Expanded(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(HtkSpace.x5),
              child: Align(
                alignment: Alignment.topLeft,
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 760),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      _SettingsRow(
                        label: 'Daemon proxy',
                        value: endpoint,
                        trailing: widget.connected ? 'Connected' : 'Offline',
                        trailingColor: widget.connected
                            ? c.signal
                            : c.textTertiary,
                      ),
                      const Hairline(),
                      _SettingsRow(
                        label: 'HTTP/3 (QUIC)',
                        value: h3Endpoint,
                        trailing: h3Endpoint == 'Disabled' ? null : 'Direct',
                        trailingColor: c.textTertiary,
                      ),
                      const Hairline(),
                      _SettingsRow(label: 'Store path', value: '~/.htk/store'),
                      const Hairline(),
                      _SettingsRow(
                        label: 'CA certificate',
                        value: widget.caPath == null || widget.caPath!.isEmpty
                            ? 'Not reported'
                            : widget.caPath!,
                      ),
                      const Hairline(),
                      _SettingsRow(
                        label: 'Saved views',
                        value: widget.viewsPath,
                      ),
                      const Hairline(),
                      _SettingsRow(
                        key: const ValueKey('settings-plugins-path'),
                        label: 'Plugins',
                        value: widget.pluginStore.path,
                      ),
                      const Hairline(),
                      _SettingsRow(
                        key: const ValueKey('settings-app-version'),
                        label: 'App version',
                        value: '$htkAppVersion ($htkAppBuildNumber)',
                      ),
                      const Hairline(),
                      _SettingsRow(
                        key: const ValueKey('settings-daemon-version'),
                        label: 'Daemon version',
                        value: widget.daemonVersion ?? 'Not reported',
                        trailing: widget.daemonManaged
                            ? 'Managed (pid ${widget.daemonPid ?? '?'})'
                            : 'External',
                        trailingColor: widget.daemonManaged
                            ? c.signal
                            : c.textTertiary,
                      ),
                      const SizedBox(height: HtkSpace.x4),
                      Text(
                        'Daemon control',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Restart stops the daemon this app started, starts a '
                        'fresh one and reconnects. A daemon started outside '
                        'HTK is never stopped.',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                      const SizedBox(height: HtkSpace.x3),
                      Row(
                        children: [
                          HtkButton(
                            key: const ValueKey('settings-restart-daemon'),
                            label: widget.restartBusy
                                ? 'Restarting…'
                                : 'Restart daemon',
                            icon: HtkIcon.replay,
                            kind: HtkButtonKind.outline,
                            onPressed:
                                widget.restartBusy ||
                                    widget.onRestartDaemon == null
                                ? null
                                : widget.onRestartDaemon,
                          ),
                          if (widget.restartBusy) ...[
                            const SizedBox(width: HtkSpace.x2),
                            const HtkSpinner(
                              key: ValueKey('settings-restart-spinner'),
                              size: 12,
                            ),
                          ],
                        ],
                      ),
                      if (widget.restartStatus != null) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          widget.restartStatus!,
                          key: const ValueKey('settings-restart-status'),
                          style: HtkType.numeric.copyWith(
                            color: widget.restartError == null
                                ? c.textSecondary
                                : c.danger,
                          ),
                        ),
                      ],
                      const SizedBox(height: HtkSpace.x4),
                      Text(
                        'Diagnostics',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Copy a report for a bug report, or save it to '
                        '~/Downloads. Tokens, cookies, passwords and other '
                        'credential values are redacted; logs are capped at the '
                        'last 200 lines.',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                      const SizedBox(height: HtkSpace.x3),
                      Row(
                        children: [
                          HtkButton(
                            key: const ValueKey('settings-copy-diagnostics'),
                            label: _diagnosticsBusy
                                ? 'Preparing…'
                                : 'Copy diagnostics',
                            icon: HtkIcon.copy,
                            kind: HtkButtonKind.outline,
                            onPressed:
                                _diagnosticsBusy ||
                                    widget.buildDiagnostics == null
                                ? null
                                : () => unawaited(_copyDiagnostics()),
                          ),
                          const SizedBox(width: HtkSpace.x2),
                          HtkButton(
                            key: const ValueKey('settings-export-diagnostics'),
                            label: 'Export diagnostics',
                            icon: HtkIcon.folder,
                            kind: HtkButtonKind.outline,
                            onPressed:
                                _diagnosticsBusy ||
                                    widget.buildDiagnostics == null
                                ? null
                                : () => unawaited(_exportDiagnostics()),
                          ),
                        ],
                      ),
                      if (_diagnosticsStatus != null) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          _diagnosticsStatus!,
                          key: const ValueKey('settings-diagnostics-status'),
                          style: HtkType.numeric.copyWith(color: c.signal),
                        ),
                      ],
                      if (_diagnosticsError != null) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          _diagnosticsError!,
                          key: const ValueKey('settings-diagnostics-error'),
                          style: HtkType.numeric.copyWith(color: c.danger),
                        ),
                      ],
                      const SizedBox(height: HtkSpace.x4),
                      Row(
                        children: [
                          Text(
                            'Team sharing (optional)',
                            style: HtkType.title.copyWith(color: c.textPrimary),
                          ),
                          const Spacer(),
                          if (_teamLoading)
                            Text(
                              'Loading…',
                              style: HtkType.numeric.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Upload an encrypted team bundle to your own relay '
                        'and copy a share link. Passphrases never leave this '
                        '$machineLabel and are never part of the link. The '
                        'relay URL is saved in ~/.htk/team_share.json; the '
                        'optional bearer token is stored in the '
                        '$credentialStoreLabel. Sharing is off by default.',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                      const SizedBox(height: HtkSpace.x3),
                      _SettingsToggle(
                        key: const ValueKey('settings-team-share-enabled'),
                        label: 'Enable relay sharing',
                        hint: 'Off by default; uploads only on explicit action',
                        value: _teamEnabled,
                        enabled: !_teamLoading && !_teamSaving,
                        onChanged: (value) =>
                            setState(() => _teamEnabled = value),
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-team-share-url'),
                        label: 'Relay base URL',
                        hint: 'e.g. https://relay.example.com',
                        controller: _teamRelayUrl,
                        enabled: !_teamLoading && !_teamSaving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-team-share-token'),
                        label: 'Bearer token (optional)',
                        hint: _teamTokenStored
                            ? 'Stored in $credentialStoreShortLabel; enter a value to replace it'
                            : 'Not stored; write-only',
                        controller: _teamToken,
                        enabled: !_teamLoading && !_teamSaving,
                        obscureText: true,
                      ),
                      const SizedBox(height: HtkSpace.x1),
                      Row(
                        children: [
                          HtkButton(
                            key: const ValueKey('settings-team-share-save'),
                            label: _teamSaving
                                ? 'Saving…'
                                : 'Save team sharing',
                            icon: HtkIcon.certificate,
                            kind: HtkButtonKind.outline,
                            onPressed: _teamLoading || _teamSaving
                                ? null
                                : () => unawaited(_saveTeamShare()),
                          ),
                          const SizedBox(width: HtkSpace.x2),
                          HtkButton(
                            key: const ValueKey(
                              'settings-team-share-clear-token',
                            ),
                            label: 'Remove token',
                            icon: HtkIcon.trash,
                            onPressed: !_teamTokenStored || _teamSaving
                                ? null
                                : () => unawaited(_clearTeamToken()),
                          ),
                        ],
                      ),
                      if (_teamStatus != null) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          _teamStatus!,
                          key: const ValueKey('settings-team-share-status'),
                          style: HtkType.numeric.copyWith(color: c.signal),
                        ),
                      ],
                      if (_teamError != null) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          _teamError!,
                          key: const ValueKey('settings-team-share-error'),
                          style: HtkType.numeric.copyWith(color: c.danger),
                        ),
                      ],
                      const SizedBox(height: HtkSpace.x4),
                      Row(
                        children: [
                          Text(
                            'AI assist (optional)',
                            style: HtkType.title.copyWith(color: c.textPrimary),
                          ),
                          const Spacer(),
                          if (_aiLoading)
                            Text(
                              'Loading…',
                              style: HtkType.numeric.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Local explain always works offline. Enabling a model '
                        'provider sends only the redacted explanation, after a '
                        'preview and explicit Send. The API key is stored in '
                        'the $credentialStoreLabel; the URL and model live in '
                        '~/.htk/ai_assist.json.',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                      const SizedBox(height: HtkSpace.x3),
                      _SettingsToggle(
                        key: const ValueKey('settings-ai-enabled'),
                        label: 'Enable model assist',
                        hint: 'Off by default; every send shows a preview',
                        value: _aiEnabled,
                        enabled: !_aiLoading && !_aiSaving,
                        onChanged: (value) =>
                            setState(() => _aiEnabled = value),
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-ai-base-url'),
                        label: 'Provider base URL',
                        hint:
                            'OpenAI-compatible, e.g. https://api.openai.com/v1',
                        controller: _aiBaseUrl,
                        enabled: !_aiLoading && !_aiSaving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-ai-model'),
                        label: 'Model',
                        hint: 'Required when model assist is enabled',
                        controller: _aiModel,
                        enabled: !_aiLoading && !_aiSaving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-ai-key'),
                        label: 'API key',
                        hint: _aiKeyStored
                            ? 'Stored in $credentialStoreShortLabel; enter a value to replace it'
                            : 'Not stored; write-only',
                        controller: _aiKey,
                        enabled: !_aiLoading && !_aiSaving,
                        obscureText: true,
                      ),
                      const SizedBox(height: HtkSpace.x1),
                      Row(
                        children: [
                          HtkButton(
                            key: const ValueKey('settings-ai-save'),
                            label: _aiSaving ? 'Saving…' : 'Save AI settings',
                            icon: HtkIcon.certificate,
                            kind: HtkButtonKind.outline,
                            onPressed: _aiLoading || _aiSaving
                                ? null
                                : () => unawaited(_saveAi()),
                          ),
                          const SizedBox(width: HtkSpace.x2),
                          HtkButton(
                            key: const ValueKey('settings-ai-clear-key'),
                            label: 'Remove key',
                            icon: HtkIcon.trash,
                            onPressed: !_aiKeyStored || _aiSaving
                                ? null
                                : () => unawaited(_clearAiKey()),
                          ),
                        ],
                      ),
                      if (_aiStatus != null) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          _aiStatus!,
                          key: const ValueKey('settings-ai-status'),
                          style: HtkType.numeric.copyWith(color: c.signal),
                        ),
                      ],
                      if (_aiError != null) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          _aiError!,
                          key: const ValueKey('settings-ai-error'),
                          style: HtkType.numeric.copyWith(color: c.danger),
                        ),
                      ],
                      const SizedBox(height: HtkSpace.x4),
                      Text(
                        'Appearance',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Theme changes apply immediately. System follows the '
                        '${Platform.isWindows ? 'Windows' : 'macOS'} appearance; '
                        'the rail toggle switches between dark and light.',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                      const SizedBox(height: HtkSpace.x3),
                      ListenableBuilder(
                        listenable: widget.appearance,
                        builder: (context, _) {
                          final mode = widget.appearance.mode;
                          return Row(
                            children: [
                              for (final choice in AppThemeMode.values) ...[
                                HtkButton(
                                  key: ValueKey('settings-theme-${choice.id}'),
                                  label: choice.label,
                                  kind: mode == choice
                                      ? HtkButtonKind.signal
                                      : HtkButtonKind.outline,
                                  tooltip: choice.description,
                                  onPressed: () => unawaited(
                                    widget.appearance.setMode(choice),
                                  ),
                                ),
                                if (choice != AppThemeMode.values.last)
                                  const SizedBox(width: HtkSpace.x2),
                              ],
                            ],
                          );
                        },
                      ),
                      if (widget.appearance.saveError != null) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          'The theme applies now but could not be saved: '
                          '${widget.appearance.saveError}',
                          style: HtkType.body.copyWith(color: c.warn),
                        ),
                      ],
                      const SizedBox(height: HtkSpace.x4),
                      PluginsSection(
                        store: widget.pluginStore,
                        sandboxLabel: defaultPluginSandboxLabel(),
                        sandboxDetail: defaultPluginSandboxDetail(),
                      ),
                      const SizedBox(height: HtkSpace.x4),
                      Text(
                        'Application',
                        style: HtkType.title.copyWith(color: c.textPrimary),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        Platform.isWindows
                            ? 'Startup and tray behaviour applies immediately. '
                                  'Launch at login adds HTK to the current '
                                  'user\'s Windows startup items; close-to-tray '
                                  'keeps HTK running in the notification area '
                                  'when the window is closed.'
                            : 'Menu bar and login behaviour applies immediately. '
                                  'Menu bar mode hides the Dock icon; '
                                  'close-to-tray keeps HTK running when the '
                                  'window is closed.',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                      const SizedBox(height: HtkSpace.x3),
                      _SettingsToggle(
                        key: const ValueKey('settings-launch-at-login'),
                        label: 'Launch at login',
                        hint: shellState.launchAtLoginSupported
                            ? 'Start HTK when you sign in'
                            : 'Requires macOS 13 or later',
                        value: shellState.launchAtLogin,
                        enabled:
                            shellState.available &&
                            shellState.launchAtLoginSupported,
                        onChanged: (value) =>
                            unawaited(shell.setLaunchAtLogin(value)),
                      ),
                      if (shell.supportsMenuBarMode)
                        _SettingsToggle(
                          key: const ValueKey('settings-menu-bar-mode'),
                          label: 'Menu bar mode',
                          hint: 'Hide the Dock icon, keep the status item',
                          value: shellState.menuBarMode,
                          enabled: shellState.available,
                          onChanged: (value) =>
                              unawaited(shell.setMenuBarMode(value)),
                        ),
                      _SettingsToggle(
                        key: const ValueKey('settings-close-to-tray'),
                        label: 'Close to tray',
                        hint: Platform.isWindows
                            ? 'Keep running in the notification area when the window is closed'
                            : 'Keep running when the window is closed',
                        value: shellState.closeToTray,
                        enabled: shellState.available,
                        onChanged: (value) =>
                            unawaited(shell.setCloseToTray(value)),
                      ),
                      if (!shellState.available) ...[
                        const SizedBox(height: HtkSpace.x1),
                        Text(
                          Platform.isWindows
                              ? 'The native tray shell is unavailable in this build.'
                              : 'The native menu bar shell is unavailable in this build.',
                          style: HtkType.body.copyWith(color: c.textTertiary),
                        ),
                      ],
                      const SizedBox(height: HtkSpace.x4),
                      Row(
                        children: [
                          Text(
                            'Daemon settings',
                            style: HtkType.title.copyWith(color: c.textPrimary),
                          ),
                          const Spacer(),
                          if (_loading)
                            Text(
                              'Loading…',
                              style: HtkType.numeric.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Saved to ~/.htk/config.json. The daemon reads these at '
                        'startup; restart it to apply changes. Flags passed to '
                        '`htk daemon` still win over the file.',
                        style: HtkType.body.copyWith(color: c.textTertiary),
                      ),
                      const SizedBox(height: HtkSpace.x3),
                      _SettingsField(
                        key: const ValueKey('settings-max-sessions'),
                        label: 'Max finished sessions',
                        hint: '0 keeps every session',
                        controller: _maxSessions,
                        enabled: editable && !_saving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-max-session-exchanges'),
                        label: 'Max exchanges per session',
                        hint: '0 keeps every exchange',
                        controller: _maxSessionExchanges,
                        enabled: editable && !_saving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-max-frame-payload'),
                        label: 'WS frame payload bytes',
                        hint: '0 stores no payloads',
                        controller: _maxFramePayloadBytes,
                        enabled: editable && !_saving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-max-exchange-payload'),
                        label: 'WS exchange payload bytes',
                        hint: 'total per exchange; 0 stores no payloads',
                        controller: _maxExchangePayloadBytes,
                        enabled: editable && !_saving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-pause-timeout'),
                        label: 'Breakpoint timeout (s)',
                        hint: '1-3600',
                        controller: _pauseTimeoutSecs,
                        enabled: editable && !_saving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-pause-body-limit'),
                        label: 'Breakpoint body bytes',
                        hint: 'buffered response body cap; 0 keeps none',
                        controller: _pauseBodyLimitBytes,
                        enabled: editable && !_saving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-h3-listen'),
                        label: 'HTTP/3 listener',
                        hint: 'host:port, or off',
                        controller: _h3Listen,
                        enabled: editable && !_saving,
                      ),
                      _SettingsToggle(
                        key: const ValueKey('settings-h3-svcb'),
                        label: 'SVCB discovery',
                        hint: 'Prefer HTTPS/SVCB records advertising h3',
                        value: _h3Svcb,
                        enabled: editable && !_saving,
                        onChanged: (value) => setState(() => _h3Svcb = value),
                      ),
                      _SettingsToggle(
                        key: const ValueKey('settings-h3-0rtt'),
                        label: 'HTTP/3 0-RTT',
                        hint: 'Replay bodyless GET/HEAD during resumption',
                        value: _h3ZeroRtt,
                        enabled: editable && !_saving,
                        onChanged: (value) =>
                            setState(() => _h3ZeroRtt = value),
                      ),
                      _SettingsToggle(
                        key: const ValueKey('settings-h3-push'),
                        label: 'HTTP/3 server push',
                        hint: 'Capture pushed responses as child exchanges',
                        value: _h3Push,
                        enabled: editable && !_saving,
                        onChanged: (value) => setState(() => _h3Push = value),
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-upstream-cas'),
                        label: 'Upstream CA paths',
                        hint: 'one PEM path per line',
                        controller: _upstreamCas,
                        maxLines: 3,
                        enabled: editable && !_saving,
                      ),
                      _SettingsField(
                        key: const ValueKey('settings-max-body-bytes'),
                        label: 'Max body bytes',
                        hint: 'buffer limit for rules and pauses',
                        controller: _maxBodyBytes,
                        enabled: editable && !_saving,
                      ),
                      const SizedBox(height: HtkSpace.x3),
                      Row(
                        children: [
                          HtkButton(
                            key: const ValueKey('settings-save'),
                            label: _saving ? 'Saving…' : 'Save',
                            kind: HtkButtonKind.signal,
                            onPressed: editable && !_saving
                                ? () => unawaited(_save())
                                : null,
                          ),
                          const SizedBox(width: HtkSpace.x2),
                          HtkButton(
                            label: 'Reload',
                            kind: HtkButtonKind.quiet,
                            onPressed: editable && !_saving
                                ? () => unawaited(_load())
                                : null,
                          ),
                          const Spacer(),
                          if (_status != null)
                            Flexible(
                              child: Text(
                                _status!,
                                key: const ValueKey('settings-status'),
                                textAlign: TextAlign.right,
                                style: HtkType.numeric.copyWith(
                                  color: c.signal,
                                ),
                              ),
                            ),
                        ],
                      ),
                      if (_error != null) ...[
                        const SizedBox(height: HtkSpace.x2),
                        Text(
                          _error!,
                          key: const ValueKey('settings-error'),
                          style: HtkType.numeric.copyWith(color: c.danger),
                        ),
                      ],
                      if (!editable) ...[
                        const SizedBox(height: HtkSpace.x2),
                        Text(
                          'Connect to the daemon to edit settings. The values '
                          'shown are the built-in defaults.',
                          style: HtkType.body.copyWith(color: c.textTertiary),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _SettingsField extends StatelessWidget {
  const _SettingsField({
    super.key,
    required this.label,
    required this.hint,
    required this.controller,
    required this.enabled,
    this.maxLines = 1,
    this.obscureText = false,
  });

  final String label;
  final String hint;
  final TextEditingController controller;
  final bool enabled;
  final int maxLines;
  final bool obscureText;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x1),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 200,
            child: Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  HtkLabel(label),
                  Text(
                    hint,
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
          ),
          Expanded(
            child: Container(
              constraints: const BoxConstraints(minHeight: 30),
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              decoration: BoxDecoration(
                color: c.surface,
                border: Border.all(color: c.hairline),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: HtkTextField(
                controller: controller,
                maxLines: maxLines,
                obscureText: obscureText,
                readOnly: !enabled,
                style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                padding: EdgeInsets.zero,
                minHeight: 24,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _SettingsRow extends StatelessWidget {
  const _SettingsRow({
    super.key,
    required this.label,
    required this.value,
    this.trailing,
    this.trailingColor,
  });

  final String label;
  final String value;
  final String? trailing;
  final Color? trailingColor;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x3),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(width: 160, child: HtkLabel(label)),
          Expanded(
            child: Text(
              value,
              style: HtkType.dataStyle.copyWith(color: c.textPrimary),
            ),
          ),
          if (trailing != null) ...[
            const SizedBox(width: HtkSpace.x2),
            StatusDot(color: trailingColor ?? c.textTertiary),
            const SizedBox(width: 6),
            Text(
              trailing!,
              style: HtkType.numeric.copyWith(
                color: trailingColor ?? c.textTertiary,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// Label + switch row for app-level (non-daemon) preferences.
class _SettingsToggle extends StatelessWidget {
  const _SettingsToggle({
    super.key,
    required this.label,
    required this.hint,
    required this.value,
    required this.enabled,
    required this.onChanged,
  });

  final String label;
  final String hint;
  final bool value;
  final bool enabled;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: HtkSpace.x1),
      child: Row(
        children: [
          SizedBox(
            width: 200,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                HtkLabel(label),
                Text(
                  hint,
                  style: HtkType.numeric.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
          Expanded(
            child: Align(
              alignment: Alignment.centerLeft,
              child: HtkToggle(
                value: value,
                onChanged: enabled ? onChanged : null,
                semanticLabel: label,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _OrphanProxyBanner extends StatelessWidget {
  const _OrphanProxyBanner({required this.busy, required this.onDisable});

  final bool busy;
  final VoidCallback onDisable;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x1,
      ),
      color: c.warn.withValues(alpha: 0.08),
      child: Row(
        children: [
          StatusDot(color: c.warn),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              'System proxy is on but the daemon is offline — browsing will fail '
              'until it is disabled.',
              style: HtkType.body.copyWith(color: c.textPrimary),
            ),
          ),
          const SizedBox(width: HtkSpace.x2),
          HtkButton(
            label: 'Disable proxy',
            icon: HtkIcon.close,
            kind: HtkButtonKind.outline,
            onPressed: busy ? null : onDisable,
          ),
        ],
      ),
    );
  }
}

/// Confirmation shown before New session closes a recording session.
class _NewSessionDialog extends StatelessWidget {
  const _NewSessionDialog({
    required this.sessionLabel,
    required this.onCancel,
    required this.onConfirm,
  });

  final String sessionLabel;
  final VoidCallback onCancel;
  final VoidCallback onConfirm;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final label = sessionLabel.isEmpty
        ? 'the current session'
        : '“$sessionLabel”';
    return ColoredBox(
      color: c.canvas.withValues(alpha: 0.72),
      child: Center(
        child: Container(
          key: const ValueKey('session-new-confirm'),
          width: 440,
          padding: const EdgeInsets.all(HtkSpace.x4),
          decoration: BoxDecoration(
            color: c.surface,
            border: Border.all(color: c.borderStrong),
            borderRadius: const BorderRadius.all(HtkRadius.panel),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                'Start a new session?',
                style: HtkType.title.copyWith(color: c.textPrimary),
              ),
              const SizedBox(height: HtkSpace.x2),
              Text(
                'This stops $label. Its captured requests stay available from '
                'the session picker.',
                style: HtkType.body.copyWith(color: c.textSecondary),
              ),
              const SizedBox(height: HtkSpace.x3),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  HtkButton(
                    key: const ValueKey('session-new-confirm-cancel'),
                    label: 'Cancel',
                    onPressed: onCancel,
                  ),
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('session-new-confirm-yes'),
                    label: 'Stop & start',
                    kind: HtkButtonKind.signal,
                    onPressed: onConfirm,
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SessionsOverlay extends StatefulWidget {
  const _SessionsOverlay({
    required this.source,
    required this.onSelect,
    required this.onClose,
    required this.onImportHar,
  });

  final LiveCaptureSource? source;
  final ValueChanged<String> onSelect;
  final VoidCallback onClose;
  final VoidCallback onImportHar;

  @override
  State<_SessionsOverlay> createState() => _SessionsOverlayState();
}

class _SessionsOverlayState extends State<_SessionsOverlay> {
  final TextEditingController _rename = TextEditingController();
  String? _renamingId;
  String? _busyId;
  final Set<String> _selected = {};
  List<Session> _pendingDelete = const [];
  bool _deleting = false;
  final Map<String, String> _messages = {};

  @override
  void dispose() {
    _rename.dispose();
    super.dispose();
  }

  void _startRename(Session session) {
    _rename.text = session.name;
    _rename.selection = TextSelection(
      baseOffset: 0,
      extentOffset: _rename.text.length,
    );
    setState(() {
      _renamingId = session.id;
      _messages.remove(session.id);
    });
  }

  Future<void> _submitRename(Session session) async {
    final source = widget.source;
    final name = _rename.text.trim();
    if (source == null) return;
    if (name.isEmpty) {
      setState(() => _messages[session.id] = 'Name must not be empty');
      return;
    }
    setState(() => _busyId = session.id);
    try {
      await source.renameSession(session.id, name);
      if (!mounted) return;
      setState(() {
        _renamingId = null;
        _messages.remove(session.id);
      });
    } catch (exception) {
      if (!mounted) return;
      setState(() => _messages[session.id] = 'Rename failed: $exception');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  void _askDelete(List<Session> sessions) {
    if (sessions.isEmpty) return;
    setState(() => _pendingDelete = sessions);
  }

  Future<void> _deleteMany(List<Session> sessions) async {
    final source = widget.source;
    if (source == null) return;
    setState(() {
      _deleting = true;
      _pendingDelete = const [];
    });
    for (final session in sessions) {
      try {
        await source.deleteSession(session.id);
        if (!mounted) return;
        setState(() {
          _selected.remove(session.id);
          _messages.remove(session.id);
        });
      } catch (exception) {
        if (!mounted) return;
        setState(() {
          _messages[session.id] = 'Delete failed: $exception';
        });
      }
    }
    if (mounted) setState(() => _deleting = false);
  }

  Future<void> _export(Session session) async {
    final source = widget.source;
    if (source == null) return;
    setState(() => _busyId = session.id);
    try {
      final path = await source.exportHar(session.id, name: session.name);
      if (!mounted) return;
      setState(() => _messages[session.id] = 'Saved $path');
    } catch (exception) {
      if (!mounted) return;
      setState(() => _messages[session.id] = 'Export failed: $exception');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final source = widget.source;
    final sessions = source?.sessions ?? const [];
    final activeId = source?.activeSessionId;
    final deletable = [
      for (final session in sessions)
        if (session.id != activeId) session,
    ];
    final allSelected =
        deletable.isNotEmpty &&
        deletable.every((session) => _selected.contains(session.id));

    return Stack(
      children: [
        Positioned.fill(
          child: GestureDetector(
            onTap: widget.onClose,
            child: const ColoredBox(color: Color(0x8C000000)),
          ),
        ),
        Center(
          child: Container(
            width: 560,
            constraints: const BoxConstraints(maxHeight: 560),
            padding: const EdgeInsets.all(HtkSpace.x5),
            decoration: BoxDecoration(
              color: c.overlay,
              borderRadius: const BorderRadius.all(HtkRadius.panel),
              border: Border.all(color: c.hairline),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    HtkCheckbox(
                      key: const ValueKey('session-select-all'),
                      value: allSelected,
                      semanticLabel: 'Select all sessions',
                      onChanged: deletable.isEmpty
                          ? null
                          : (value) => setState(() {
                              _selected.clear();
                              if (value) {
                                _selected.addAll(
                                  deletable.map((session) => session.id),
                                );
                              }
                            }),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    const HtkLabel('Sessions'),
                    const Spacer(),
                    HtkButton(
                      key: const ValueKey('session-delete-selected'),
                      label: _selected.isEmpty
                          ? 'Delete'
                          : 'Delete (${_selected.length})',
                      kind: HtkButtonKind.danger,
                      onPressed: _selected.isEmpty || _deleting
                          ? null
                          : () => _askDelete([
                              for (final session in sessions)
                                if (_selected.contains(session.id)) session,
                            ]),
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    HtkButton(
                      label: 'Import HAR',
                      key: const ValueKey('session-import-har'),
                      kind: HtkButtonKind.quiet,
                      onPressed: widget.onImportHar,
                    ),
                    const SizedBox(width: HtkSpace.x2),
                    RailButton(
                      icon: HtkIcon.close,
                      onTap: widget.onClose,
                      tooltip: 'Close sessions',
                    ),
                  ],
                ),
                const SizedBox(height: HtkSpace.x3),
                const Hairline(),
                const SizedBox(height: HtkSpace.x2),
                if (sessions.isEmpty)
                  Padding(
                    padding: const EdgeInsets.all(HtkSpace.x4),
                    child: Text(
                      'No sessions recorded yet.',
                      style: HtkType.body.copyWith(color: c.textTertiary),
                    ),
                  )
                else
                  Flexible(
                    child: ListView.builder(
                      shrinkWrap: true,
                      itemCount: sessions.length,
                      itemBuilder: (context, index) =>
                          _sessionRow(context, sessions[index], source),
                    ),
                  ),
                const SizedBox(height: HtkSpace.x3),
                Text(
                  'Switching loads stored exchanges; live updates continue only '
                  'for the active session.',
                  style: HtkType.body.copyWith(color: c.textTertiary),
                ),
              ],
            ),
          ),
        ),
        if (_pendingDelete.isNotEmpty) _deleteDialog(c),
      ],
    );
  }

  Widget _deleteDialog(HtkPalette c) {
    final count = _pendingDelete.length;
    final label = count == 1 ? 'this session' : '$count sessions';
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('session-delete-dialog'),
            width: 420,
            padding: const EdgeInsets.all(HtkSpace.x4),
            decoration: BoxDecoration(
              color: c.surface,
              border: Border.all(color: c.borderStrong),
              borderRadius: const BorderRadius.all(HtkRadius.panel),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  count == 1 ? 'Delete session?' : 'Delete sessions?',
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: HtkSpace.x2),
                Text(
                  'Delete $label? Their exchanges and unreferenced bodies are '
                  'removed. This cannot be undone.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x3),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    HtkButton(
                      key: const ValueKey('session-delete-cancel'),
                      label: 'Cancel',
                      onPressed: () =>
                          setState(() => _pendingDelete = const []),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('session-delete-confirm'),
                      label: 'Delete',
                      kind: HtkButtonKind.danger,
                      onPressed: () => unawaited(_deleteMany(_pendingDelete)),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _sessionRow(
    BuildContext context,
    Session session,
    LiveCaptureSource? source,
  ) {
    final c = HtkTheme.of(context).c;
    final selected = session.id == source?.sessionId;
    final active = session.id == source?.activeSessionId;
    final closed = session.endedAtUnixMs > 0;
    final paused = active && !closed && source?.recording == false;
    final color = closed
        ? c.textTertiary
        : paused
        ? c.warn
        : c.signal;
    final state = closed
        ? 'closed'
        : paused
        ? 'paused'
        : 'recording';
    final startedAt = session.startedAtUnixMs > 0
        ? relativeTimeLabel(
            DateTime.fromMillisecondsSinceEpoch(
              session.startedAtUnixMs.toInt(),
            ),
          )
        : '';
    final name = session.name.isEmpty ? session.id : session.name;
    final busy = _busyId == session.id;
    final message = _messages[session.id];

    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x2,
        vertical: HtkSpace.x2,
      ),
      decoration: BoxDecoration(
        color: selected ? c.raised : const Color(0x00000000),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: () => widget.onSelect(session.id),
            child: Row(
              children: [
                if (!active)
                  HtkCheckbox(
                    key: ValueKey('session-select-${session.id}'),
                    value: _selected.contains(session.id),
                    semanticLabel: 'Select $name',
                    onChanged: (value) => setState(() {
                      if (value) {
                        _selected.add(session.id);
                      } else {
                        _selected.remove(session.id);
                      }
                    }),
                  )
                else
                  HtkTooltip(
                    message: 'The active session cannot be deleted',
                    child: HtkCheckbox(
                      key: ValueKey('session-select-${session.id}'),
                      value: false,
                      semanticLabel: 'Active session cannot be selected',
                      onChanged: null,
                    ),
                  ),
                StatusDot(color: color),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Flexible(
                            child: Text(
                              name,
                              style: HtkType.bodyMedium.copyWith(
                                color: c.textPrimary,
                              ),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (selected) ...[
                            const SizedBox(width: 6),
                            _HeaderTag(label: 'current', color: c.signal),
                          ],
                        ],
                      ),
                      Row(
                        children: [
                          Flexible(
                            child: Text(
                              session.id,
                              style: HtkType.numeric.copyWith(
                                color: c.textTertiary,
                              ),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (startedAt.isNotEmpty) ...[
                            const SizedBox(width: 8),
                            Text(
                              startedAt,
                              style: HtkType.numeric.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                Column(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    Text(
                      '${session.requestCount.toInt()} req',
                      style: HtkType.numeric.copyWith(color: c.textSecondary),
                    ),
                    Text(
                      '${session.bytesCaptured.toInt()} B',
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ],
                ),
                const SizedBox(width: HtkSpace.x3),
                SizedBox(
                  width: 64,
                  child: Text(
                    state,
                    textAlign: TextAlign.right,
                    style: HtkType.numeric.copyWith(color: color),
                  ),
                ),
              ],
            ),
          ),
          // The active session is controlled from the command bar; only
          // historical sessions get destructive actions.
          if (!active) ...[
            const SizedBox(height: HtkSpace.x1),
            if (_renamingId == session.id)
              Row(
                children: [
                  Expanded(
                    child: Container(
                      decoration: BoxDecoration(
                        border: Border.all(color: c.hairline),
                        borderRadius: const BorderRadius.all(HtkRadius.control),
                      ),
                      child: HtkTextField(
                        key: ValueKey('session-rename-field-${session.id}'),
                        controller: _rename,
                        autofocus: true,
                        placeholder: 'Session name',
                        onSubmitted: (_) => _submitRename(session),
                        onCancel: () => setState(() => _renamingId = null),
                      ),
                    ),
                  ),
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: ValueKey('session-rename-save-${session.id}'),
                    label: 'Save',
                    kind: HtkButtonKind.outline,
                    onPressed: busy ? null : () => _submitRename(session),
                  ),
                  HtkButton(
                    label: 'Cancel',
                    onPressed: () => setState(() => _renamingId = null),
                  ),
                ],
              )
            else
              Row(
                children: [
                  const Spacer(),
                  _SessionIconButton(
                    key: ValueKey('session-rename-${session.id}'),
                    icon: HtkIcon.edit,
                    tooltip: 'Rename',
                    onTap: busy ? null : () => _startRename(session),
                  ),
                  _SessionIconButton(
                    key: ValueKey('session-export-${session.id}'),
                    icon: HtkIcon.download,
                    tooltip: 'Export HAR',
                    onTap: busy ? null : () => _export(session),
                  ),
                  _SessionIconButton(
                    key: ValueKey('session-delete-${session.id}'),
                    icon: HtkIcon.trash,
                    tooltip: 'Delete',
                    color: c.danger,
                    onTap: busy ? null : () => _askDelete([session]),
                  ),
                ],
              ),
            if (message != null)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  message,
                  key: ValueKey('session-message-${session.id}'),
                  style: HtkType.numeric.copyWith(
                    color: message.contains('failed')
                        ? c.danger
                        : c.textTertiary,
                  ),
                ),
              ),
          ],
        ],
      ),
    );
  }
}

/// Compact 22 px icon action used in the sessions overlay.
class _SessionIconButton extends StatefulWidget {
  const _SessionIconButton({
    super.key,
    required this.icon,
    required this.tooltip,
    required this.onTap,
    this.color,
  });

  final HtkIcon icon;
  final String tooltip;
  final VoidCallback? onTap;
  final Color? color;

  @override
  State<_SessionIconButton> createState() => _SessionIconButtonState();
}

class _SessionIconButtonState extends State<_SessionIconButton> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Semantics(
      button: true,
      label: widget.tooltip,
      enabled: widget.onTap != null,
      child: HtkTooltip(
        message: widget.tooltip,
        child: MouseRegion(
          cursor: widget.onTap == null
              ? SystemMouseCursors.basic
              : SystemMouseCursors.click,
          onEnter: (_) => setState(() => _hovered = true),
          onExit: (_) => setState(() => _hovered = false),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: widget.onTap,
            child: Container(
              width: 22,
              height: 22,
              decoration: BoxDecoration(
                color: _hovered && widget.onTap != null
                    ? c.raised
                    : const Color(0x00000000),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Center(
                child: HtkGlyph(
                  widget.icon,
                  size: 13,
                  color: widget.onTap == null
                      ? c.textTertiary
                      : widget.color ?? c.textSecondary,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
