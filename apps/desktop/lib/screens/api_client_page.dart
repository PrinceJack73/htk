/// API testing client: collections, request builder, response and history.
///
/// The page is a view over [ApiWorkspaceController]; the shell owns the
/// controller so drafts survive rail switches. Design primitives only, no
/// Material widgets and no new packages.
library;

import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart' show ValueListenable;
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../design/icons.dart';
import '../design/primitives.dart';
import '../design/selectable_text.dart';
import '../design/text_field.dart';
import '../design/tokens.dart';
import '../design/tooltip.dart';
import '../src/api/api_history.dart';
import '../src/api/api_models.dart';
import '../src/api/api_variable_text.dart';
import '../src/api/api_variables.dart';
import '../src/api/api_workspace.dart';
import '../src/body/body_content.dart';
import '../src/editor/monaco_pane.dart';
import '../src/editor/monaco_variables.dart';
import '../src/graphql/graphql_schema_store.dart';
import '../src/graphql/operations.dart';
import '../src/graphql/response_validation.dart';
import '../src/graphql/schema.dart';
import '../src/graphql/schema_loader.dart';
import '../src/plugins/plugin.dart';
import '../src/plugins/plugin_hook.dart';
import '../src/plugins/plugin_runner_factory.dart';
import '../src/plugins/plugin_store.dart';
import '../src/plugins/plugin_transform.dart';
import 'api_details_dialog.dart';
import 'api_environment_panel.dart';
import 'api_import_dialog.dart';
import 'api_runner_view.dart';
import 'api_session_panel.dart';
import 'graphql_query_workspace.dart';
import 'graphql_response_summary.dart';
import 'graphql_schema_tab.dart';
import 'grpc_bidi_dialog.dart';
import 'grpc_stream_dialog.dart';
import 'api_tests_view.dart';
import 'body_inspector_view.dart';
import 'team_bundle_dialog.dart';

enum _SidebarTab { collections, history, runner }

enum _NewMenuPage { root, grpc }

enum _BuilderTab {
  params,
  headers,
  body,
  auth,
  tests,
  comments,
  settings,
  graphqlSchema,
}

enum _GraphqlSchemaSourceKind { file, url, introspection }

class _GraphqlSchemaSource {
  const _GraphqlSchemaSource(this.kind, this.value);

  final _GraphqlSchemaSourceKind kind;
  final String value;

  String get signature => '${kind.name}:$value';
}

class _GraphqlRequestSchemaState {
  GraphqlSchema? schema;
  String? error;
  bool busy = false;
  bool initialized = false;
  String signature = '';
  String localFilePath = '';
  bool localFileTouched = false;
  String? autoAttemptedUrl;
  int token = 0;
}

enum _ResponseTab { body, headers, trailers }

class ApiClientPage extends StatefulWidget {
  const ApiClientPage({
    super.key,
    required this.controller,
    this.monacoEnabled = true,
    this.pluginStore,
    this.pluginHookRunner,
    this.pluginTransformTimeout = pluginHookDefaultTimeout,
    this.graphqlSchemaStore,
    this.graphqlSchemaLoader,
  });

  final ApiWorkspaceController controller;
  final GraphqlSchemaStore? graphqlSchemaStore;
  final GraphqlSchemaLoader? graphqlSchemaLoader;

  /// Tests disable the WebView-hosted JSON editor.
  final bool monacoEnabled;

  /// Injectable plugin storage. Defaults to `~/.htk/plugins.json`.
  final PluginStore? pluginStore;

  /// Injectable sandbox. Defaults to the real WebView runner.
  final PluginHookRunner? pluginHookRunner;

  /// Per-plugin transform budget; tests can shorten it.
  final Duration pluginTransformTimeout;

  @override
  State<ApiClientPage> createState() => _ApiClientPageState();
}

class _ApiClientPageState extends State<ApiClientPage> {
  final VariableTextEditingController _url = VariableTextEditingController();
  final VariableTextEditingController _bodyText =
      VariableTextEditingController();
  final VariableTextEditingController _username =
      VariableTextEditingController();
  final VariableTextEditingController _password =
      VariableTextEditingController();
  final VariableTextEditingController _token = VariableTextEditingController();
  final VariableTextEditingController _apiKeyName =
      VariableTextEditingController();
  final VariableTextEditingController _apiKeyValue =
      VariableTextEditingController();
  final VariableTextEditingController _oauthTokenUrl =
      VariableTextEditingController();
  final VariableTextEditingController _oauthClientId =
      VariableTextEditingController();
  final VariableTextEditingController _oauthClientSecret =
      VariableTextEditingController();
  final VariableTextEditingController _oauthScope =
      VariableTextEditingController();
  final VariableTextEditingController _oauthRefreshToken =
      VariableTextEditingController();
  final VariableTextEditingController _graphqlVariables =
      VariableTextEditingController();
  final TextEditingController _persistedQueryId = TextEditingController();
  final TextEditingController _timeout = TextEditingController();
  final TextEditingController _maxRedirects = TextEditingController();
  final TextEditingController _commentText = TextEditingController();
  final TextEditingController _prompt = TextEditingController();
  final MonacoController _monaco = MonacoController();
  final MonacoController _graphqlMonaco = MonacoController();

  _BuilderTab _builderTab = _BuilderTab.params;
  String? _controlledRequestId;
  String? _monacoKeySuffix;
  bool _monacoReady = false;
  bool _methodMenuOpen = false;

  String? _promptTitle;
  String? _promptApplyLabel;
  void Function(String value)? _promptApply;
  String? _deleteName;
  String? _deleteKind;
  VoidCallback? _deleteAction;

  bool _importOpen = false;

  bool _environmentPanelOpen = false;
  bool _detailsOpen = false;
  bool _graphqlMonacoReady = false;
  GraphqlSchema? _graphqlSchema;
  String? _graphqlSchemaError;
  bool _graphqlSchemaBusy = false;
  final Map<String, _GraphqlRequestSchemaState> _graphqlSchemaStates = {};
  Timer? _graphqlAutoIntrospectTimer;
  String? _graphqlAutoIntrospectRequestId;
  String? _graphqlAutoIntrospectUrl;
  int _graphqlQueryRevision = 0;
  final ValueNotifier<bool> _grpcStreamOpen = ValueNotifier<bool>(false);
  final ValueNotifier<bool> _grpcBidiOpen = ValueNotifier<bool>(false);

  // Shared with the isolated response pane so schema/transform updates do not
  // rebuild the rest of the page.
  final ValueNotifier<GraphqlSchema?> _graphqlSchemaNotifier = ValueNotifier(
    null,
  );
  final ValueNotifier<String?> _pluginTransformStatus = ValueNotifier(null);
  final ValueNotifier<({String? status, String? error})> _exportNotice =
      ValueNotifier((status: null, error: null));

  final GlobalKey _sidebarKey = GlobalKey(debugLabel: 'api-sidebar');
  final GlobalKey _responseKey = GlobalKey(debugLabel: 'api-response-pane');
  late Widget _sidebar;
  late Widget _responsePane;

  bool _exportOpen = false;
  bool _exportBusy = false;
  bool _teamBundleOpen = false;

  PluginStore? _ownedPluginStore;
  PluginHookRunner? _ownedPluginRunner;
  Future<void>? _pluginsLoad;
  List<Plugin> _plugins = const [];
  bool _pluginsLoading = true;
  String? _pluginsError;

  GraphqlSchemaStore get _schemaStore =>
      widget.graphqlSchemaStore ?? GraphqlSchemaStore.instance;

  PluginStore get _pluginStore =>
      widget.pluginStore ?? (_ownedPluginStore ??= PluginStore());

  PluginHookRunner get _pluginRunner =>
      widget.pluginHookRunner ??
      (_ownedPluginRunner ??= createPluginHookRunner());

  PluginTransformService get _pluginTransforms => PluginTransformService(
    runner: _pluginRunner,
    timeout: widget.pluginTransformTimeout,
  );

  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_onWorkspaceChanged);
    unawaited(widget.controller.ensureLoaded());
    unawaited(_ensurePluginsLoaded());
    _syncFromDraft();
    _rebuildRegions();
    unawaited(_ensureSchemaStoreLoaded());
  }

  void _rebuildRegions() {
    final controller = widget.controller;
    _sidebar = _ApiSidebar(
      key: _sidebarKey,
      controller: controller,
      exportNotice: _exportNotice,
      onOpenEnvironmentPanel: () =>
          setState(() => _environmentPanelOpen = true),
      onOpenImport: () => setState(() => _importOpen = true),
      onOpenExport: _openExport,
      onOpenTeamBundle: () => setState(() => _teamBundleOpen = true),
      onNewCollection: _newCollection,
      onNewHttpRequest: () => unawaited(_addHttpRequest()),
      onNewGraphqlRequest: () => unawaited(_addGraphqlRequest()),
      onAddFolder: () => unawaited(_addFolder()),
      onOpenGrpcStream: () => _grpcStreamOpen.value = true,
      onOpenGrpcBidi: () => _grpcBidiOpen.value = true,
      onRenameSelection: _renameSelection,
      onDeleteSelection: _deleteSelection,
      onHistoryReopened: _onHistoryReopened,
    );
    _responsePane = _ApiResponsePane(
      key: _responseKey,
      controller: controller,
      transformStatus: _pluginTransformStatus,
      graphqlSchema: _graphqlSchemaNotifier,
    );
  }

  void _onHistoryReopened() {
    if (!mounted) return;
    setState(
      () => _builderTab =
          widget.controller.selectedDraft?.isGraphqlRequest == true
          ? _BuilderTab.body
          : _BuilderTab.params,
    );
  }

  void _openExport() {
    if (widget.controller.selectedCollection == null) return;
    _exportNotice.value = (status: null, error: null);
    setState(() => _exportOpen = true);
  }

  Future<void> _ensurePluginsLoaded({bool force = false}) {
    final existing = _pluginsLoad;
    if (existing != null && !force) return existing;
    final future = _loadPlugins();
    _pluginsLoad = future;
    return future;
  }

  Future<void> _loadPlugins() async {
    if (mounted) {
      setState(() {
        _pluginsLoading = true;
        _pluginsError = null;
      });
    }
    try {
      final plugins = await _pluginStore.load();
      if (!mounted) return;
      setState(() {
        _plugins = plugins;
        _pluginsLoading = false;
        _pluginsError = null;
      });
    } on Object catch (error) {
      if (!mounted) return;
      setState(() {
        _pluginsLoading = false;
        _pluginsError = 'Could not read plugins: $error';
      });
    }
  }

  void _openSettingsTab() {
    setState(() => _builderTab = _BuilderTab.settings);
    unawaited(_ensurePluginsLoaded(force: true));
  }

  List<Plugin> _pluginsForHook(String hook) {
    return [
      for (final plugin in _plugins)
        if (plugin.enabled && plugin.supports(hook)) plugin,
    ]..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
  }

  List<Plugin> _selectedPlugins(List<String> ids, String hook) {
    final byId = {for (final plugin in _plugins) plugin.id: plugin};
    final selected = <Plugin>[];
    for (final id in ids) {
      final plugin = byId[id];
      if (plugin == null) {
        throw PluginTransformException(
          'Plugin "$id" is selected for this request but is no longer '
          'available. Open Settings → Plugins and update the selection.',
        );
      }
      if (!plugin.enabled) {
        throw PluginTransformException(
          'Plugin "${plugin.name}" is disabled. Re-enable it in Settings → '
          'Plugins or clear the selection for this request.',
        );
      }
      if (!plugin.supports(hook)) {
        throw PluginTransformException(
          'Plugin "${plugin.name}" does not declare the "$hook" hook.',
        );
      }
      selected.add(plugin);
    }
    return selected;
  }

  @override
  void didUpdateWidget(ApiClientPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onWorkspaceChanged);
      widget.controller.addListener(_onWorkspaceChanged);
      _controlledRequestId = null;
      _syncedPreviewRevision = -1;
      _cancelAutoIntrospect();
      _graphqlSchemaStates.clear();
      _rebuildRegions();
      unawaited(widget.controller.ensureLoaded());
      _syncFromDraft();
      unawaited(_ensureSchemaStoreLoaded());
    }
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onWorkspaceChanged);
    _cancelAutoIntrospect();
    _graphqlSchemaNotifier.dispose();
    _grpcStreamOpen.dispose();
    _grpcBidiOpen.dispose();
    _pluginTransformStatus.dispose();
    _exportNotice.dispose();
    _url.dispose();
    _bodyText.dispose();
    _username.dispose();
    _password.dispose();
    _token.dispose();
    _apiKeyName.dispose();
    _apiKeyValue.dispose();
    _oauthTokenUrl.dispose();
    _oauthClientId.dispose();
    _oauthClientSecret.dispose();
    _oauthScope.dispose();
    _oauthRefreshToken.dispose();
    _graphqlVariables.dispose();
    _persistedQueryId.dispose();
    _timeout.dispose();
    _maxRedirects.dispose();
    _commentText.dispose();
    _prompt.dispose();
    final runner = _ownedPluginRunner;
    if (runner != null) unawaited(runner.dispose());
    super.dispose();
  }

  void _onWorkspaceChanged() {
    if (!mounted) return;
    final nextId = widget.controller.selectedDraft?.id;
    if (nextId == _controlledRequestId) return;
    _syncFromDraft();
    setState(() {});
  }

  void _syncFromDraft() {
    final draft = widget.controller.selectedDraft;
    if (draft == null) {
      _controlledRequestId = null;
      _detailsOpen = false;
      _cancelAutoIntrospect();
      _applySchemaGlobals(null);
      return;
    }
    if (draft.id != _controlledRequestId) {
      _controlledRequestId = draft.id;
      _detailsOpen = false;
      _methodMenuOpen = false;
      _monacoReady = false;
      _graphqlMonacoReady = false;
      _cancelAutoIntrospect();
      _graphqlSchema = null;
      _graphqlSchemaNotifier.value = null;
      _graphqlSchemaError = null;
      _graphqlSchemaBusy = false;
      _monacoKeySuffix = null;
      _graphqlQueryRevision++;
      _pluginTransformStatus.value = null;
      if (draft.isGraphqlRequest) {
        _builderTab = _BuilderTab.body;
      } else if (_builderTab == _BuilderTab.graphqlSchema) {
        _builderTab = _BuilderTab.params;
      }
      _url.text = draft.spec.url;
      _bodyText.text = draft.spec.body.text;
      _username.text = draft.auth.username;
      _password.text = draft.auth.password;
      _token.text = draft.auth.token;
      _apiKeyName.text = draft.auth.apiKeyName;
      _apiKeyValue.text = draft.auth.apiKeyValue;
      _oauthTokenUrl.text = draft.auth.oauthTokenUrl;
      _oauthClientId.text = draft.auth.oauthClientId;
      _oauthClientSecret.text = draft.auth.oauthClientSecret;
      _oauthScope.text = draft.auth.oauthScope;
      _oauthRefreshToken.text = draft.auth.oauthRefreshToken;
      _graphqlVariables.text = draft.spec.body.graphqlVariables;
      _persistedQueryId.text = draft.spec.body.persistedQueryId;
      _timeout.text = '${draft.spec.settings.timeoutMs}';
      _maxRedirects.text = '${draft.spec.settings.maxRedirects}';
      _commentText.clear();
      _syncSchemaForDraft(draft);
      if (!_schemaStore.isLoaded) {
        unawaited(_ensureSchemaStoreLoaded());
      }
    }
  }

  // -------------------------------------------------------------------------
  // GraphQL schema state
  // -------------------------------------------------------------------------

  Future<void> _ensureSchemaStoreLoaded() async {
    try {
      await _schemaStore.ensureLoaded();
    } on Object {
      // Schema refs are best effort; fall back to URL/introspection sources.
    }
    if (!mounted) return;
    _onSchemaStoreLoaded();
  }

  void _onSchemaStoreLoaded() {
    if (!mounted) return;
    final draft = widget.controller.selectedDraft;
    if (draft != null && draft.isGraphqlRequest) {
      final state = _graphqlSchemaStates[draft.id];
      if (state != null && state.initialized && !state.localFileTouched) {
        final source = _schemaSourceFor(draft, state);
        if (source.signature != state.signature) {
          _switchSchemaSource(
            draft,
            state,
            source,
            autoLoad: source.kind == _GraphqlSchemaSourceKind.introspection,
            clearSchema: true,
            rebuild: false,
          );
        }
      }
    }
    setState(() {});
  }

  String _localSchemaPath(String requestId) {
    final state = _graphqlSchemaStates[requestId];
    if (state != null && state.localFileTouched) return state.localFilePath;
    return _schemaStore.localFileFor(requestId) ?? '';
  }

  _GraphqlSchemaSource _schemaSourceFor(
    ApiRequest draft,
    _GraphqlRequestSchemaState state,
  ) {
    final attachedUrl = draft.graphqlSchemaUrl.trim();
    if (attachedUrl.isNotEmpty) {
      return _GraphqlSchemaSource(_GraphqlSchemaSourceKind.url, attachedUrl);
    }
    final local = _localSchemaPath(draft.id).trim();
    if (local.isNotEmpty) {
      return _GraphqlSchemaSource(_GraphqlSchemaSourceKind.file, local);
    }
    return _GraphqlSchemaSource(
      _GraphqlSchemaSourceKind.introspection,
      draft.spec.url.trim(),
    );
  }

  GraphqlSchemaLoader _schemaLoaderFor(ApiRequest draft) {
    final configured = widget.graphqlSchemaLoader;
    Future<GraphqlSchema> introspect(String url) async {
      final collection = widget.controller.selectedCollection;
      if (collection == null) {
        throw const GraphqlSchemaException(
          'Select a collection before fetching a GraphQL schema.',
        );
      }
      final selected = widget.controller.selectedDraft;
      final request = selected != null && selected.id == draft.id
          ? selected
          : draft;
      return widget.controller.fetchGraphqlSchema(
        request,
        collection,
        urlOverride: url,
      );
    }

    if (configured == null) {
      return GraphqlSchemaLoader(introspect: introspect);
    }
    if (configured.introspect != null) return configured;
    return GraphqlSchemaLoader(
      fetchText: configured.fetchText,
      readFile: configured.readFile,
      introspect: introspect,
    );
  }

  _GraphqlRequestSchemaState _ensureSchemaState(ApiRequest draft) {
    final state = _graphqlSchemaStates.putIfAbsent(
      draft.id,
      _GraphqlRequestSchemaState.new,
    );
    if (!state.localFileTouched) {
      state.localFilePath = _schemaStore.localFileFor(draft.id) ?? '';
    }
    return state;
  }

  void _applySchemaGlobals(String? requestId) {
    final state = requestId == null ? null : _graphqlSchemaStates[requestId];
    _graphqlSchema = state?.schema;
    _graphqlSchemaError = state?.error;
    _graphqlSchemaBusy = state?.busy ?? false;
    if (_graphqlSchemaNotifier.value != _graphqlSchema) {
      _graphqlSchemaNotifier.value = _graphqlSchema;
    }
  }

  void _syncSchemaForDraft(ApiRequest draft) {
    if (!draft.isGraphqlRequest) {
      _cancelAutoIntrospect();
      _applySchemaGlobals(null);
      return;
    }
    final state = _ensureSchemaState(draft);
    final source = _schemaSourceFor(draft, state);
    if (!state.initialized) {
      state.initialized = true;
      state.signature = source.signature;
      state.schema = null;
      state.error = null;
      state.busy = false;
      state.autoAttemptedUrl = null;
      state.token++;
      _applySchemaGlobals(draft.id);
      _startSchemaForSource(
        draft,
        state,
        source,
        auto: source.kind == _GraphqlSchemaSourceKind.introspection,
      );
      return;
    }
    if (source.signature != state.signature) {
      _switchSchemaSource(
        draft,
        state,
        source,
        autoLoad: source.kind == _GraphqlSchemaSourceKind.introspection,
        clearSchema: true,
        rebuild: false,
      );
      return;
    }
    _applySchemaGlobals(draft.id);
    if (source.kind == _GraphqlSchemaSourceKind.introspection) {
      _maybeScheduleAutoIntrospect(draft, state, source);
    }
  }

  void _startSchemaForSource(
    ApiRequest draft,
    _GraphqlRequestSchemaState state,
    _GraphqlSchemaSource source, {
    required bool auto,
  }) {
    if (source.kind == _GraphqlSchemaSourceKind.introspection) {
      if (auto) {
        _maybeScheduleAutoIntrospect(draft, state, source);
        return;
      }
      _beginSchemaLoad(draft, state, source, auto: false, clearSchema: false);
      return;
    }
    _beginSchemaLoad(draft, state, source, auto: false, clearSchema: false);
  }

  void _beginSchemaLoad(
    ApiRequest draft,
    _GraphqlRequestSchemaState state,
    _GraphqlSchemaSource source, {
    required bool auto,
    required bool clearSchema,
  }) {
    final token = ++state.token;
    state.busy = true;
    state.error = null;
    if (clearSchema) state.schema = null;
    if (auto) state.autoAttemptedUrl = source.value;
    _applySchemaGlobals(draft.id);
    unawaited(_runSchemaLoad(draft, state, source, token));
  }

  Future<void> _runSchemaLoad(
    ApiRequest draft,
    _GraphqlRequestSchemaState state,
    _GraphqlSchemaSource source,
    int token,
  ) async {
    GraphqlSchema? schema;
    String? errorText;
    try {
      switch (source.kind) {
        case _GraphqlSchemaSourceKind.file:
          schema = await _schemaLoaderFor(draft).loadFile(source.value);
        case _GraphqlSchemaSourceKind.url:
          schema = await _schemaLoaderFor(draft).loadUrl(source.value);
        case _GraphqlSchemaSourceKind.introspection:
          final collection = widget.controller.selectedCollection;
          if (collection == null) {
            throw const GraphqlSchemaException(
              'Select a collection before fetching a GraphQL schema.',
            );
          }
          schema = await widget.controller.fetchGraphqlSchema(
            draft,
            collection,
          );
      }
    } on Object catch (error) {
      errorText = _describe(error);
    }
    if (!mounted) return;
    if (state.token != token) return;
    if (state.signature != source.signature) return;
    final selected = widget.controller.selectedDraft;
    if (selected != null && selected.id == draft.id) {
      final currentSource = _schemaSourceFor(selected, state);
      if (currentSource.signature != source.signature) return;
    }
    state.busy = false;
    if (errorText != null) {
      state.error = errorText;
    } else {
      state.schema = schema;
      state.error = null;
      if (source.kind == _GraphqlSchemaSourceKind.file) {
        unawaited(
          _rememberRecentSchema(
            GraphqlSchemaLocation(
              kind: GraphqlSchemaLocationKind.file,
              location: source.value,
            ),
          ),
        );
      } else if (source.kind == _GraphqlSchemaSourceKind.url) {
        unawaited(
          _rememberRecentSchema(
            GraphqlSchemaLocation(
              kind: GraphqlSchemaLocationKind.url,
              location: source.value,
            ),
          ),
        );
      }
    }
    if (selected?.id == draft.id) {
      _applySchemaGlobals(draft.id);
      setState(() {});
    }
  }

  Future<void> _rememberRecentSchema(GraphqlSchemaLocation location) async {
    try {
      await _schemaStore.rememberRecent(location);
    } on Object {
      // Persistence is best effort.
    }
  }

  Future<void> _persistLocalSchemaFile(String requestId, String path) async {
    try {
      await _schemaStore.setLocalFile(requestId, path);
    } on Object {
      // Persistence is best effort.
    }
  }

  Future<void> _clearLocalSchemaFile(String requestId) async {
    try {
      await _schemaStore.clearLocalFile(requestId);
    } on Object {
      // Persistence is best effort.
    }
  }

  void _switchSchemaSource(
    ApiRequest draft,
    _GraphqlRequestSchemaState state,
    _GraphqlSchemaSource source, {
    required bool autoLoad,
    required bool clearSchema,
    bool rebuild = true,
  }) {
    _cancelAutoIntrospect();
    state.token++;
    state.signature = source.signature;
    if (clearSchema) state.schema = null;
    state.error = null;
    state.busy = false;
    state.autoAttemptedUrl = null;
    _applySchemaGlobals(draft.id);
    _startSchemaForSource(draft, state, source, auto: autoLoad);
    _applySchemaGlobals(draft.id);
    if (rebuild && mounted) setState(() {});
  }

  void _cancelAutoIntrospect() {
    _graphqlAutoIntrospectTimer?.cancel();
    _graphqlAutoIntrospectTimer = null;
    _graphqlAutoIntrospectRequestId = null;
    _graphqlAutoIntrospectUrl = null;
  }

  bool _validGraphqlUrl(String raw) {
    final uri = Uri.tryParse(raw.trim());
    return uri != null &&
        (uri.scheme == 'http' || uri.scheme == 'https') &&
        uri.host.isNotEmpty;
  }

  void _maybeScheduleAutoIntrospect(
    ApiRequest draft,
    _GraphqlRequestSchemaState state,
    _GraphqlSchemaSource source,
  ) {
    if (!draft.isGraphqlRequest) return;
    if (source.kind != _GraphqlSchemaSourceKind.introspection) return;
    final url = source.value.trim();
    if (!_validGraphqlUrl(url)) return;
    if (state.autoAttemptedUrl == url) return;
    if (state.busy || state.schema != null || state.error != null) return;
    if (_graphqlAutoIntrospectTimer != null &&
        _graphqlAutoIntrospectRequestId == draft.id &&
        _graphqlAutoIntrospectUrl == url) {
      return;
    }
    _cancelAutoIntrospect();
    _graphqlAutoIntrospectRequestId = draft.id;
    _graphqlAutoIntrospectUrl = url;
    _graphqlAutoIntrospectTimer = Timer(const Duration(milliseconds: 600), () {
      _graphqlAutoIntrospectTimer = null;
      final requestId = _graphqlAutoIntrospectRequestId;
      final targetUrl = _graphqlAutoIntrospectUrl;
      _graphqlAutoIntrospectRequestId = null;
      _graphqlAutoIntrospectUrl = null;
      if (!mounted || requestId == null || targetUrl == null) return;
      if (!widget.controller.connected) return;
      final draft = widget.controller.selectedDraft;
      if (draft == null || draft.id != requestId || !draft.isGraphqlRequest) {
        return;
      }
      if (draft.spec.url.trim() != targetUrl) return;
      final state = _graphqlSchemaStates[requestId];
      if (state == null || !state.initialized) return;
      if (state.signature != 'introspection:$targetUrl') return;
      if (state.autoAttemptedUrl == targetUrl ||
          state.busy ||
          state.schema != null ||
          state.error != null) {
        return;
      }
      final source = _GraphqlSchemaSource(
        _GraphqlSchemaSourceKind.introspection,
        targetUrl,
      );
      _beginSchemaLoad(draft, state, source, auto: true, clearSchema: false);
      if (mounted) setState(() {});
    });
  }

  void _attachGraphqlSchemaFile(String rawPath) {
    final path = rawPath.trim();
    if (path.isEmpty) return;
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    _cancelAutoIntrospect();
    final state = _ensureSchemaState(draft);
    state.localFileTouched = true;
    state.localFilePath = path;
    if (draft.graphqlSchemaUrl.isNotEmpty) {
      _mutate((draft) => draft.graphqlSchemaUrl = '');
    }
    unawaited(_persistLocalSchemaFile(draft.id, path));
    final source = _GraphqlSchemaSource(_GraphqlSchemaSourceKind.file, path);
    _switchSchemaSource(
      draft,
      state,
      source,
      autoLoad: false,
      clearSchema: true,
    );
  }

  void _attachGraphqlSchemaUrl(String rawUrl) {
    final url = rawUrl.trim();
    if (url.isEmpty) return;
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    _cancelAutoIntrospect();
    final state = _ensureSchemaState(draft);
    state.localFileTouched = true;
    state.localFilePath = '';
    unawaited(_clearLocalSchemaFile(draft.id));
    _mutate((draft) => draft.graphqlSchemaUrl = url);
    final source = _GraphqlSchemaSource(_GraphqlSchemaSourceKind.url, url);
    _switchSchemaSource(
      draft,
      state,
      source,
      autoLoad: false,
      clearSchema: true,
    );
  }

  void _useGraphqlIntrospection() {
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    _cancelAutoIntrospect();
    final state = _ensureSchemaState(draft);
    state.localFileTouched = true;
    state.localFilePath = '';
    unawaited(_clearLocalSchemaFile(draft.id));
    if (draft.graphqlSchemaUrl.isNotEmpty) {
      _mutate((draft) => draft.graphqlSchemaUrl = '');
    }
    final source = _GraphqlSchemaSource(
      _GraphqlSchemaSourceKind.introspection,
      draft.spec.url.trim(),
    );
    _switchSchemaSource(
      draft,
      state,
      source,
      autoLoad: false,
      clearSchema: true,
    );
  }

  void _refreshGraphqlSchema() {
    final draft = widget.controller.selectedDraft;
    if (draft == null || !draft.isGraphqlRequest) return;
    final state = _ensureSchemaState(draft);
    if (state.busy) return;
    _cancelAutoIntrospect();
    final source = _schemaSourceFor(draft, state);
    if (!state.initialized) {
      state.initialized = true;
      state.signature = source.signature;
    } else if (source.signature != state.signature) {
      state.signature = source.signature;
      state.schema = null;
      state.error = null;
      state.autoAttemptedUrl = null;
    }
    _beginSchemaLoad(draft, state, source, auto: false, clearSchema: false);
    if (mounted) setState(() {});
  }

  void _onGraphqlUrlChanged(ApiRequest draft) {
    if (!draft.isGraphqlRequest) return;
    final state = _graphqlSchemaStates[draft.id];
    if (state == null || !state.initialized) {
      _syncSchemaForDraft(draft);
      return;
    }
    final source = _schemaSourceFor(draft, state);
    if (source.signature == state.signature) return;
    _switchSchemaSource(
      draft,
      state,
      source,
      autoLoad: source.kind == _GraphqlSchemaSourceKind.introspection,
      clearSchema: true,
    );
  }

  // -------------------------------------------------------------------------
  // Draft mutation
  // -------------------------------------------------------------------------

  void _mutate(void Function(ApiRequest draft) change) {
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    change(draft);
    widget.controller.updateDraft(draft);
  }

  /// Latest display-only variable previews for the open draft.
  Map<String, ApiVariablePreview> _variables = const {};
  int _syncedPreviewRevision = -1;

  /// Recompute previews and push them into the shared builder controllers.
  ///
  /// Called from [_buildBuilder] so every editable field renders the current
  /// colours; ordinary draft edits keep the same revision and skip the work.
  Map<String, ApiVariablePreview> _syncVariablePreviews() {
    final revision = widget.controller.variablePreviewRevision;
    if (revision == _syncedPreviewRevision) return _variables;
    _syncedPreviewRevision = revision;
    final variables = widget.controller.previewVariables();
    if (identical(variables, _variables)) return variables;
    _variables = variables;
    _monacoVariablesCache = null;
    for (final controller in [
      _url,
      _bodyText,
      _username,
      _password,
      _token,
      _apiKeyName,
      _apiKeyValue,
      _oauthTokenUrl,
      _oauthClientId,
      _oauthClientSecret,
      _oauthScope,
      _oauthRefreshToken,
      _graphqlVariables,
    ]) {
      controller.setVariables(variables);
    }
    return variables;
  }

  Map<String, MonacoVariable>? _monacoVariablesCache;
  Map<String, ApiVariablePreview>? _monacoVariablesSource;

  Map<String, MonacoVariable> _monacoVariables() {
    if (identical(_monacoVariablesSource, _variables) &&
        _monacoVariablesCache != null) {
      return _monacoVariablesCache!;
    }
    final variables = {
      for (final entry in _variables.entries)
        entry.key: MonacoVariable(
          name: entry.value.name,
          value: entry.value.displayValue,
          scope: entry.value.scopeLabel,
          secret: entry.value.secret,
          undefined: !entry.value.defined,
        ),
    };
    _monacoVariablesSource = _variables;
    _monacoVariablesCache = variables;
    return variables;
  }

  Future<void> _flushBody() async {
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    final id = draft.id;
    final queryRevision = _graphqlQueryRevision;
    final wasGraphql = draft.spec.body.mode == ApiBodyMode.graphql;
    if (_usesMonaco(draft) && _monacoReady) {
      final text = await _monaco.getValue();
      if (!mounted) return;
      final current = widget.controller.selectedDraft;
      if (current == null || current.id != id) return;
      final staleReplace = wasGraphql && _graphqlQueryRevision != queryRevision;
      if (!staleReplace && text != current.spec.body.text) {
        current.spec.body.text = text;
        _reconcileGraphqlOperation(current);
        widget.controller.updateDraft(current);
      }
    }
    if (wasGraphql && _usesMonaco(draft) && _graphqlMonacoReady) {
      final variables = await _graphqlMonaco.getValue();
      if (!mounted) return;
      final current = widget.controller.selectedDraft;
      if (current == null || current.id != id) return;
      if (current.spec.body.mode != ApiBodyMode.graphql) return;
      if (variables != current.spec.body.graphqlVariables) {
        current.spec.body.graphqlVariables = variables;
        widget.controller.updateDraft(current);
      }
    }
  }

  bool _usesMonaco(ApiRequest draft) =>
      widget.monacoEnabled &&
      MonacoPane.isSupported &&
      (draft.spec.body.mode == ApiBodyMode.raw ||
          draft.spec.body.mode == ApiBodyMode.json ||
          draft.spec.body.mode == ApiBodyMode.graphql);

  void _onUrlChanged(String value) {
    _mutate((draft) => draft.spec.url = value);
    final draft = widget.controller.selectedDraft;
    if (draft != null) _onGraphqlUrlChanged(draft);
  }

  void _onUrlSubmitted(String value) {
    final draft = widget.controller.selectedDraft;
    if (draft != null && draft.isGraphqlRequest) {
      _onUrlChanged(value);
      return;
    }
    final (base, params) = splitUrlQuery(value);
    if (params.isEmpty) {
      _onUrlChanged(value);
      return;
    }
    _mutate((draft) {
      draft.spec.url = base;
      draft.params = params;
    });
    _url.text = base;
    if (widget.controller.selectedDraft?.isGraphqlRequest == true) {
      _onGraphqlUrlChanged(widget.controller.selectedDraft!);
    }
    setState(() => _builderTab = _BuilderTab.params);
  }

  void _setBodyMode(ApiBodyMode mode) {
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    unawaited(_flushBody());
    _cancelAutoIntrospect();
    _mutate((draft) {
      draft.spec.body.mode = mode;
      if (mode == ApiBodyMode.graphql) draft.spec.method = 'POST';
    });
    _bodyText.text = draft.spec.body.text;
    _graphqlVariables.text = draft.spec.body.graphqlVariables;
    _persistedQueryId.text = draft.spec.body.persistedQueryId;
    _monacoReady = false;
    _graphqlMonacoReady = false;
    _monacoKeySuffix = mode.name;
    _graphqlQueryRevision++;
    if (mode == ApiBodyMode.graphql) {
      _builderTab = _BuilderTab.body;
      _methodMenuOpen = false;
    } else if (_builderTab == _BuilderTab.graphqlSchema) {
      _builderTab = _BuilderTab.params;
    }
    _syncSchemaForDraft(draft);
    setState(() {});
  }

  void _replaceGraphqlQuery(String query) {
    final draft = widget.controller.selectedDraft;
    if (draft == null || !draft.isGraphqlRequest) return;
    final operations = parseGraphqlOperations(query);
    final names = {
      for (final operation in operations)
        if ((operation.name ?? '').trim().isNotEmpty) operation.name!.trim(),
    };
    final currentOperation = draft.spec.body.operationName.trim();
    final nextOperation =
        currentOperation.isNotEmpty && !names.contains(currentOperation)
        ? ''
        : currentOperation;
    _graphqlQueryRevision++;
    _mutate((draft) {
      draft.spec.body.text = query;
      if (nextOperation != draft.spec.body.operationName) {
        draft.spec.body.operationName = nextOperation;
      }
    });
    _bodyText.text = query;
    if (_monacoReady) {
      unawaited(_monaco.setValue(query));
    }
    if (mounted) setState(() {});
  }

  void _reconcileGraphqlOperation(ApiRequest draft) {
    final selected = draft.spec.body.operationName.trim();
    if (selected.isEmpty) return;
    final operations = parseGraphqlOperations(draft.spec.body.text);
    if (operations.any(
      (operation) => (operation.name ?? '').trim() == selected,
    )) {
      return;
    }
    draft.spec.body.operationName = '';
  }

  void _onBodyTextChanged(String value) {
    _mutate((draft) {
      draft.spec.body.mode = draft.spec.body.mode == ApiBodyMode.none
          ? ApiBodyMode.raw
          : draft.spec.body.mode;
      draft.spec.body.text = value;
      _reconcileGraphqlOperation(draft);
    });
  }

  void _setAuthType(ApiAuthType type) {
    _mutate((draft) => draft.auth.type = type);
    setState(() {});
  }

  void _setHttpVersion(String version) {
    _mutate((draft) => draft.spec.settings.httpVersion = version);
    setState(() {});
  }

  void _onTimeoutChanged(String value) {
    final parsed = int.tryParse(value.trim());
    if (parsed == null) return;
    _mutate((draft) => draft.spec.settings.timeoutMs = parsed.clamp(1, 600000));
  }

  void _onMaxRedirectsChanged(String value) {
    final parsed = int.tryParse(value.trim());
    if (parsed == null) return;
    _mutate((draft) => draft.spec.settings.maxRedirects = parsed.clamp(0, 50));
  }

  Future<void> _saveRequest() async {
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    await _flushBody();
    if (!mounted) return;
    await widget.controller.saveRequest(draft);
  }

  Future<void> _sendRequest() async {
    final draft = widget.controller.selectedDraft;
    final collection = widget.controller.selectedCollection;
    if (draft == null || collection == null) return;
    if (draft.isGraphqlRequest && draft.spec.method != 'POST') {
      draft.spec.method = 'POST';
      widget.controller.updateDraft(draft);
    }
    final requestIds = List<String>.of(draft.requestPluginIds);
    final responseIds = List<String>.of(draft.responsePluginIds);
    if (requestIds.isNotEmpty || responseIds.isNotEmpty) {
      await _ensurePluginsLoaded();
    }
    await _flushBody();
    if (!mounted) return;
    _pluginTransformStatus.value = requestIds.isEmpty
        ? null
        : 'Running ${requestIds.length} request transform(s)…';
    try {
      await widget.controller.send(
        draft,
        collection,
        beforeSend: requestIds.isEmpty
            ? null
            : (document) async {
                final plugins = _selectedPlugins(requestIds, requestHookId);
                final transformed = await _pluginTransforms.transformRequest(
                  document: document,
                  plugins: plugins,
                );
                if (mounted) {
                  _pluginTransformStatus.value =
                      'Request transform applied: '
                      '${plugins.map((plugin) => plugin.name).join(', ')}.';
                }
                return transformed;
              },
        afterResponse: responseIds.isEmpty
            ? null
            : (response) async {
                final plugins = _selectedPlugins(responseIds, responseHookId);
                final transformed = await _pluginTransforms.transformResponse(
                  response: response,
                  plugins: plugins,
                );
                if (mounted) {
                  _pluginTransformStatus.value =
                      'Response transform applied: '
                      '${plugins.map((plugin) => plugin.name).join(', ')}.';
                }
                return transformed;
              },
      );
    } finally {
      if (mounted && widget.controller.sendError != null) {
        _pluginTransformStatus.value = null;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Prompt / delete / import / export actions
  // -------------------------------------------------------------------------

  void _openPrompt({
    required String title,
    required String initial,
    required String applyLabel,
    required void Function(String value) onApply,
  }) {
    _prompt
      ..text = initial
      ..selection = TextSelection(baseOffset: 0, extentOffset: initial.length);
    setState(() {
      _promptTitle = title;
      _promptApplyLabel = applyLabel;
      _promptApply = onApply;
    });
  }

  void _closePrompt() {
    setState(() {
      _promptTitle = null;
      _promptApply = null;
      _promptApplyLabel = null;
    });
  }

  void _applyPrompt() {
    final apply = _promptApply;
    final value = _prompt.text.trim();
    if (apply == null || value.isEmpty) return;
    _closePrompt();
    apply(value);
  }

  void _newCollection() {
    _openPrompt(
      title: 'New collection',
      initial: 'Collection',
      applyLabel: 'Create',
      onApply: (name) => unawaited(widget.controller.createCollection(name)),
    );
  }

  Future<void> _addHttpRequest() => _createRequest(name: 'HTTP request');

  Future<void> _addGraphqlRequest() async {
    if (mounted) setState(() => _builderTab = _BuilderTab.body);
    await _createRequest(
      name: 'GraphQL request',
      spec: ApiRequestSpec(
        method: 'POST',
        body: ApiBody(
          mode: ApiBodyMode.graphql,
          text: 'query MyQuery {\n  \n}',
          graphqlVariables: '{}',
          operationName: 'MyQuery',
        ),
      ),
    );
  }

  Future<void> _createRequest({
    required String name,
    ApiRequestSpec? spec,
  }) async {
    final request = await widget.controller.addRequest(name: name, spec: spec);
    if (!mounted) return;
    _openPrompt(
      title: 'Request name',
      initial: request.name,
      applyLabel: 'Rename',
      onApply: (name) => unawaited(widget.controller.renameItem(request, name)),
    );
  }

  Future<void> _addFolder() async {
    final folder = await widget.controller.addFolder(name: 'New folder');
    _openPrompt(
      title: 'Folder name',
      initial: folder.name,
      applyLabel: 'Rename',
      onApply: (name) => unawaited(widget.controller.renameItem(folder, name)),
    );
  }

  void _renameSelection() {
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    if (collection == null) return;
    final item = controller.selectedNode;
    final request = controller.selectedStoredRequest;
    final target = item ?? request;
    _openPrompt(
      title: target == null ? 'Rename collection' : 'Rename',
      initial: target?.name ?? collection.name,
      applyLabel: 'Rename',
      onApply: (name) {
        if (target == null) {
          unawaited(controller.renameCollection(collection, name));
        } else {
          unawaited(controller.renameItem(target, name));
        }
      },
    );
  }

  void _deleteSelection() {
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    if (collection == null) return;
    final item = controller.selectedNode ?? controller.selectedStoredRequest;
    setState(() {
      _deleteName = item?.name ?? collection.name;
      _deleteKind = item == null
          ? 'collection'
          : item is ApiFolder
          ? 'folder'
          : 'request';
      _deleteAction = () {
        if (item == null) {
          unawaited(controller.deleteCollection(collection));
        } else {
          unawaited(controller.deleteItem(item));
        }
      };
    });
  }

  void _closeDeleteDialog() {
    setState(() {
      _deleteName = null;
      _deleteKind = null;
      _deleteAction = null;
    });
  }

  void _confirmDelete() {
    final action = _deleteAction;
    _closeDeleteDialog();
    action?.call();
  }

  Future<void> _runExport() async {
    final collection = widget.controller.selectedCollection;
    if (collection == null) return;
    _exportNotice.value = (status: null, error: null);
    setState(() => _exportBusy = true);
    try {
      final path = await widget.controller.exportPostman(collection);
      if (!mounted) return;
      final warnings = widget.controller.lastExportWarnings;
      setState(() {
        _exportBusy = false;
        _exportOpen = false;
      });
      _exportNotice.value = (
        status: warnings.isEmpty
            ? 'Exported to $path'
            : 'Exported to $path — ${warnings.join(' ')}',
        error: null,
      );
    } catch (error) {
      if (!mounted) return;
      setState(() => _exportBusy = false);
      _exportNotice.value = (status: null, error: _describe(error));
    }
  }

  static String _describe(Object error) {
    final text = error.toString();
    return text.startsWith('Exception: ') ? text.substring(11) : text;
  }

  // -------------------------------------------------------------------------
  // Build
  // -------------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final draft = widget.controller.selectedDraft;
    return ColoredBox(
      color: c.canvas,
      child: Stack(
        children: [
          LayoutBuilder(
            builder: (context, constraints) {
              final sidebarWidth = constraints.maxWidth >= 1100 ? 248.0 : 220.0;
              final sidebar = SizedBox(
                width: sidebarWidth,
                // Keep sidebar repaints (menu closing, hover) from repainting
                // the request builder / Monaco platform views beside it.
                child: RepaintBoundary(child: _sidebar),
              );
              final builderRegion = RepaintBoundary(
                child: _buildBuilderRegion(c),
              );
              final responseRegion = RepaintBoundary(child: _responsePane);
              if (constraints.maxWidth >= 1100) {
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    sidebar,
                    const Hairline(axis: Axis.vertical),
                    Expanded(flex: 6, child: builderRegion),
                    const Hairline(axis: Axis.vertical),
                    Expanded(flex: 5, child: responseRegion),
                  ],
                );
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Expanded(
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        sidebar,
                        const Hairline(axis: Axis.vertical),
                        Expanded(child: builderRegion),
                      ],
                    ),
                  ),
                  const Hairline(),
                  Expanded(child: responseRegion),
                ],
              );
            },
          ),
          // The gRPC composers live in their own notifier-driven slots so
          // opening/closing them never rebuilds the API page (or its Monaco
          // platform view) behind the modal.
          Positioned.fill(
            child: ValueListenableBuilder<bool>(
              valueListenable: _grpcStreamOpen,
              builder: (context, open, _) {
                if (!open || widget.controller.client == null) {
                  return const SizedBox.shrink();
                }
                return RepaintBoundary(
                  child: GrpcStreamDialog(
                    send: widget.controller.streamApiRequest,
                    initialUrl: _url.text,
                    onClose: () => _grpcStreamOpen.value = false,
                  ),
                );
              },
            ),
          ),
          Positioned.fill(
            child: ValueListenableBuilder<bool>(
              valueListenable: _grpcBidiOpen,
              builder: (context, open, _) {
                if (!open || widget.controller.client == null) {
                  return const SizedBox.shrink();
                }
                return RepaintBoundary(
                  child: GrpcBidiDialog(
                    bidiSend: widget.controller.bidiApiRequest,
                    initialUrl: _url.text,
                    onClose: () => _grpcBidiOpen.value = false,
                  ),
                );
              },
            ),
          ),
          if (_importOpen)
            Positioned.fill(
              child: ApiImportDialog(
                controller: widget.controller,
                onClose: () => setState(() => _importOpen = false),
              ),
            ),
          if (_exportOpen) _buildExportOverlay(c),
          if (_teamBundleOpen)
            Positioned.fill(
              child: TeamBundleDialog(
                controller: widget.controller,
                onClose: () => setState(() => _teamBundleOpen = false),
              ),
            ),
          if (_environmentPanelOpen)
            ApiEnvironmentPanel(
              controller: widget.controller,
              onClose: () => setState(() => _environmentPanelOpen = false),
            ),
          ListenableBuilder(
            listenable: widget.controller.draftRevision,
            builder: (context, _) {
              final draft = widget.controller.selectedDraft;
              final needsPluginSandbox =
                  draft != null &&
                  (draft.requestPluginIds.isNotEmpty ||
                      draft.responsePluginIds.isNotEmpty);
              if (!needsPluginSandbox) return const SizedBox.shrink();
              return Positioned(
                left: 0,
                bottom: 0,
                child: SizedBox(
                  width: 1,
                  height: 1,
                  child: _pluginRunner.buildHost(context),
                ),
              );
            },
          ),
          if (_detailsOpen && draft != null && draft.documentation != null)
            Positioned.fill(
              child: ApiDetailsDialog(
                request: draft,
                onClose: () => setState(() => _detailsOpen = false),
              ),
            ),
          if (_promptTitle != null) _buildPromptOverlay(c),
          if (_deleteAction != null) _buildDeleteDialog(c),
        ],
      ),
    );
  }

  Widget _buildBuilderRegion(HtkPalette c) {
    return ListenableBuilder(
      listenable: widget.controller.builderRevision,
      builder: (context, _) => _buildBuilder(HtkTheme.of(context).c),
    );
  }

  Widget _buildDeleteDialog(HtkPalette c) {
    final kind = _deleteKind ?? 'item';
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-delete-dialog'),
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
                  'Delete $kind?',
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: HtkSpace.x2),
                Text(
                  '"${_deleteName ?? ''}" will be removed. This cannot be undone.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x3),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    HtkButton(
                      key: const ValueKey('api-delete-cancel'),
                      label: 'Cancel',
                      onPressed: _closeDeleteDialog,
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-delete-confirm'),
                      label: 'Delete',
                      kind: HtkButtonKind.danger,
                      onPressed: _confirmDelete,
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

  // -------------------------------------------------------------------------
  // Builder
  // -------------------------------------------------------------------------

  Widget _buildBuilder(HtkPalette c) {
    final draft = widget.controller.selectedDraft;
    if (draft == null) {
      return _EmptyPane(
        key: const ValueKey('api-builder-empty'),
        title: 'No request open',
        detail: 'Pick a request in the collection tree, or create one.',
        action: HtkButton(
          key: const ValueKey('api-builder-new'),
          label: 'New request',
          icon: HtkIcon.send,
          kind: HtkButtonKind.outline,
          onPressed: widget.controller.selectedCollection == null
              ? null
              : () => unawaited(_addHttpRequest()),
        ),
      );
    }
    final dirty = widget.controller.isRequestDirty(draft);
    final variables = _syncVariablePreviews();
    return Container(
      key: const ValueKey('api-builder'),
      color: c.canvas,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            color: c.surface,
            padding: const EdgeInsets.fromLTRB(
              HtkSpace.x3,
              HtkSpace.x2,
              HtkSpace.x3,
              HtkSpace.x2,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    if (draft.isGraphqlRequest)
                      _graphqlBadge(c)
                    else
                      _methodButton(draft, c),
                    const SizedBox(width: HtkSpace.x1),
                    Expanded(
                      child: Container(
                        height: 32,
                        padding: const EdgeInsets.symmetric(horizontal: 6),
                        decoration: BoxDecoration(
                          color: c.canvas,
                          border: Border.all(color: c.borderStrong),
                          borderRadius: const BorderRadius.all(
                            HtkRadius.control,
                          ),
                        ),
                        child: ApiVariableHover(
                          controller: _url,
                          variables: variables,
                          onChanged: _onUrlChanged,
                          child: HtkTextField(
                            key: const ValueKey('api-url'),
                            controller: _url,
                            placeholder: 'https://api.example.com/v1/…',
                            padding: EdgeInsets.zero,
                            minHeight: 28,
                            onChanged: _onUrlChanged,
                            onSubmitted: _onUrlSubmitted,
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    if (draft.documentation != null) ...[
                      _TreeIconButton(
                        key: const ValueKey('api-details-button'),
                        icon: HtkIcon.info,
                        tooltip: 'API details',
                        color: c.info,
                        onTap: () => setState(() => _detailsOpen = true),
                      ),
                      const SizedBox(width: HtkSpace.x1),
                    ],
                    HtkButton(
                      key: const ValueKey('api-save'),
                      label: 'Save',
                      onPressed: (!widget.controller.connected || !dirty)
                          ? null
                          : () => unawaited(_saveRequest()),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-send'),
                      label: 'Send',
                      icon: HtkIcon.send,
                      kind: HtkButtonKind.signal,
                      onPressed:
                          (!widget.controller.connected ||
                              widget.controller.sending)
                          ? null
                          : () => unawaited(_sendRequest()),
                    ),
                    if (dirty) ...[
                      const SizedBox(width: HtkSpace.x1),
                      Container(
                        key: const ValueKey('api-dirty'),
                        width: 7,
                        height: 7,
                        decoration: BoxDecoration(
                          color: c.warn,
                          shape: BoxShape.circle,
                        ),
                      ),
                    ],
                  ],
                ),
                if (!draft.isGraphqlRequest && _methodMenuOpen)
                  Padding(
                    padding: const EdgeInsets.only(top: HtkSpace.x1),
                    child: Wrap(
                      spacing: 4,
                      children: [
                        for (final method in apiMethods)
                          HtkButton(
                            key: ValueKey('api-method-option-$method'),
                            label: method,
                            kind: draft.spec.method == method
                                ? HtkButtonKind.outline
                                : HtkButtonKind.quiet,
                            onPressed: () {
                              _mutate((draft) => draft.spec.method = method);
                              setState(() => _methodMenuOpen = false);
                            },
                          ),
                      ],
                    ),
                  ),
              ],
            ),
          ),
          if (widget.controller.variableWarnings.isNotEmpty)
            _InlineNotice(
              key: const ValueKey('api-variable-warnings'),
              color: c.warn,
              text: widget.controller.variableWarnings.join('\n'),
            ),
          const Hairline(),
          Container(
            color: c.surface,
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: [
                  if (!draft.isGraphqlRequest) ...[
                    HtkTab(
                      key: const ValueKey('api-tab-params'),
                      label: 'Params',
                      count: draft.params.length,
                      selected: _builderTab == _BuilderTab.params,
                      onTap: () =>
                          setState(() => _builderTab = _BuilderTab.params),
                    ),
                    const SizedBox(width: HtkSpace.x3),
                  ],
                  HtkTab(
                    key: const ValueKey('api-tab-headers'),
                    label: 'Headers',
                    count: draft.spec.headers.length,
                    selected: _builderTab == _BuilderTab.headers,
                    onTap: () =>
                        setState(() => _builderTab = _BuilderTab.headers),
                  ),
                  const SizedBox(width: HtkSpace.x3),
                  HtkTab(
                    key: const ValueKey('api-tab-body'),
                    label: draft.isGraphqlRequest ? 'Query' : 'Body',
                    selected: _builderTab == _BuilderTab.body,
                    onTap: () => setState(() => _builderTab = _BuilderTab.body),
                  ),
                  if (draft.isGraphqlRequest) ...[
                    const SizedBox(width: HtkSpace.x3),
                    HtkTab(
                      key: const ValueKey('api-tab-graphql-schema'),
                      label: 'Schema',
                      selected: _builderTab == _BuilderTab.graphqlSchema,
                      onTap: () => setState(
                        () => _builderTab = _BuilderTab.graphqlSchema,
                      ),
                    ),
                  ],
                  const SizedBox(width: HtkSpace.x3),
                  HtkTab(
                    key: const ValueKey('api-tab-auth'),
                    label: draft.isGraphqlRequest ? 'Authorization' : 'Auth',
                    selected: _builderTab == _BuilderTab.auth,
                    onTap: () => setState(() => _builderTab = _BuilderTab.auth),
                  ),
                  const SizedBox(width: HtkSpace.x3),
                  HtkTab(
                    key: const ValueKey('api-tab-tests'),
                    label: 'Tests',
                    selected: _builderTab == _BuilderTab.tests,
                    onTap: () =>
                        setState(() => _builderTab = _BuilderTab.tests),
                  ),
                  const SizedBox(width: HtkSpace.x3),
                  HtkTab(
                    key: const ValueKey('api-tab-comments'),
                    label: 'Comments',
                    count: draft.comments.length,
                    selected: _builderTab == _BuilderTab.comments,
                    onTap: () =>
                        setState(() => _builderTab = _BuilderTab.comments),
                  ),
                  const SizedBox(width: HtkSpace.x3),
                  HtkTab(
                    key: const ValueKey('api-tab-settings'),
                    label: 'Settings',
                    selected: _builderTab == _BuilderTab.settings,
                    onTap: _openSettingsTab,
                  ),
                  const SizedBox(width: HtkSpace.x3),
                  HtkButton(
                    key: const ValueKey('api-grpc-stream'),
                    label: 'gRPC stream',
                    icon: HtkIcon.send,
                    onPressed: widget.controller.canStreamApi
                        ? () => _grpcStreamOpen.value = true
                        : null,
                  ),
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('api-grpc-bidi'),
                    label: 'gRPC bidi',
                    icon: HtkIcon.send,
                    onPressed: widget.controller.canBidiApi
                        ? () => _grpcBidiOpen.value = true
                        : null,
                  ),
                ],
              ),
            ),
          ),
          const Hairline(),
          Expanded(child: _buildBuilderTab(draft, c)),
        ],
      ),
    );
  }

  Widget _graphqlBadge(HtkPalette c) {
    final color = c.signal;
    return Container(
      key: const ValueKey('api-graphql-badge'),
      height: 32,
      padding: const EdgeInsets.symmetric(horizontal: 8),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        border: Border.all(color: color.withValues(alpha: 0.35)),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          HtkGlyph(HtkIcon.graphql, size: 12, color: color),
          const SizedBox(width: 4),
          Text(
            'GraphQL',
            style: HtkType.pill.copyWith(color: color, fontSize: 11),
          ),
        ],
      ),
    );
  }

  Widget _methodButton(ApiRequest draft, HtkPalette c) {
    final color = c.forMethod(draft.spec.method);
    return GestureDetector(
      key: const ValueKey('api-method-picker'),
      behavior: HitTestBehavior.opaque,
      onTap: () => setState(() => _methodMenuOpen = !_methodMenuOpen),
      child: Container(
        height: 32,
        padding: const EdgeInsets.symmetric(horizontal: 8),
        decoration: BoxDecoration(
          color: color.withValues(alpha: 0.10),
          border: Border.all(color: color.withValues(alpha: 0.35)),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              draft.spec.method.toUpperCase(),
              style: HtkType.pill.copyWith(color: color, fontSize: 11),
            ),
            const SizedBox(width: 4),
            HtkGlyph(HtkIcon.chevronRight, size: 10, color: color),
          ],
        ),
      ),
    );
  }

  Widget _buildBuilderTab(ApiRequest draft, HtkPalette c) {
    switch (_builderTab) {
      case _BuilderTab.params:
        return _KeyValueEditor(
          key: ValueKey('api-params-${draft.id}'),
          prefix: 'param',
          rows: draft.params,
          namePlaceholder: 'query key',
          valuePlaceholder: 'value',
          variables: _variables,
          onChanged: (rows) => _mutate((draft) => draft.params = rows),
        );
      case _BuilderTab.headers:
        return _KeyValueEditor(
          key: ValueKey('api-headers-${draft.id}'),
          prefix: 'header',
          rows: draft.spec.headers,
          namePlaceholder: 'Header-Name',
          valuePlaceholder: 'value',
          variables: _variables,
          onChanged: (rows) => _mutate((draft) => draft.spec.headers = rows),
        );
      case _BuilderTab.body:
        return draft.isGraphqlRequest
            ? _buildGraphqlQueryTab(draft, c)
            : _buildBodyTab(draft, c);
      case _BuilderTab.auth:
        return _buildAuthTab(draft, c);
      case _BuilderTab.tests:
        return ApiTestsView(
          key: const ValueKey('api-tests-view'),
          assertions: draft.tests,
          results: widget.controller.testResults,
          onChanged: (tests) => widget.controller.updateTests(draft, tests),
          extractions: draft.extract,
          extractionResults: widget.controller.extractionResults,
          onExtractionsChanged: (extractions) =>
              widget.controller.updateExtractions(draft, extractions),
        );
      case _BuilderTab.comments:
        return _buildCommentsTab(draft, c);
      case _BuilderTab.settings:
        return _buildSettingsTab(draft, c);
      case _BuilderTab.graphqlSchema:
        return draft.isGraphqlRequest
            ? _buildGraphqlSchemaTab(draft)
            : _KeyValueEditor(
                key: ValueKey('api-params-${draft.id}'),
                prefix: 'param',
                rows: draft.params,
                namePlaceholder: 'query key',
                valuePlaceholder: 'value',
                variables: _variables,
                onChanged: (rows) => _mutate((draft) => draft.params = rows),
              );
    }
  }

  Widget _buildBodyTab(ApiRequest draft, HtkPalette c) {
    final body = draft.spec.body;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          color: c.surface,
          padding: const EdgeInsets.symmetric(
            horizontal: HtkSpace.x3,
            vertical: HtkSpace.x1,
          ),
          child: Wrap(
            spacing: 4,
            runSpacing: 4,
            children: [
              for (final mode in ApiBodyMode.values)
                if (mode != ApiBodyMode.graphql)
                  HtkButton(
                    key: ValueKey('api-body-mode-${mode.name}'),
                    label: _bodyModeLabel(mode),
                    kind: body.mode == mode
                        ? HtkButtonKind.outline
                        : HtkButtonKind.quiet,
                    onPressed: () => _setBodyMode(mode),
                  ),
            ],
          ),
        ),
        const Hairline(),
        Expanded(
          child: switch (body.mode) {
            ApiBodyMode.none => const _EmptyPane(
              title: 'No request body',
              detail: 'Choose Raw, JSON, Base64 or Multipart.',
            ),
            ApiBodyMode.multipart => _MultipartEditor(
              key: ValueKey('api-multipart-${draft.id}'),
              fields: body.multipart,
              onChanged: (fields) =>
                  _mutate((draft) => draft.spec.body.multipart = fields),
            ),
            ApiBodyMode.graphql => _buildGraphqlQueryTab(draft, c),
            _ => _buildTextBody(draft, c),
          },
        ),
      ],
    );
  }

  Widget _buildTextBody(ApiRequest draft, HtkPalette c) {
    final body = draft.spec.body;
    if (_usesMonaco(draft)) {
      return MonacoPane(
        key: ValueKey(
          'api-monaco-${draft.id}-${body.mode.name}-'
          '${_monacoKeySuffix ?? '0'}',
        ),
        text: body.text,
        language: body.mode == ApiBodyMode.json ? 'json' : 'plaintext',
        controller: _monaco,
        variables: _monacoVariables(),
        onReady: () => _monacoReady = true,
        onChanged: () => unawaited(_flushBody()),
      );
    }
    return Padding(
      padding: const EdgeInsets.all(HtkSpace.x3),
      child: Container(
        decoration: BoxDecoration(
          color: c.canvas,
          border: Border.all(color: c.hairline),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        padding: const EdgeInsets.symmetric(
          horizontal: HtkSpace.x2,
          vertical: HtkSpace.x1,
        ),
        child: ApiVariableHover(
          controller: _bodyText,
          variables: _variables,
          onChanged: _onBodyTextChanged,
          child: HtkTextField(
            key: const ValueKey('api-body-editor'),
            controller: _bodyText,
            placeholder: body.mode == ApiBodyMode.base64
                ? 'Base64 encoded bytes'
                : body.mode == ApiBodyMode.json
                ? '{\n  "key": "value"\n}'
                : 'Request body',
            maxLines: 20,
            minHeight: 240,
            style: HtkType.dataStyle.copyWith(color: c.textPrimary),
            onChanged: _onBodyTextChanged,
          ),
        ),
      ),
    );
  }

  Widget _buildGraphqlFallbackEditor({
    required Key fieldKey,
    required VariableTextEditingController controller,
    required ValueChanged<String> onChanged,
    required String placeholder,
    required HtkPalette c,
    int maxLines = 20,
  }) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final height = constraints.maxHeight;
        final lines = height.isFinite
            ? ((height - 12) / 17).floor().clamp(1, maxLines)
            : maxLines;
        return ApiVariableHover(
          controller: controller,
          variables: _variables,
          onChanged: onChanged,
          child: HtkTextField(
            key: fieldKey,
            controller: controller,
            placeholder: placeholder,
            maxLines: lines,
            minHeight: 0,
            padding: const EdgeInsets.symmetric(
              horizontal: HtkSpace.x2,
              vertical: 4,
            ),
            style: HtkType.dataStyle.copyWith(color: c.textPrimary),
            onChanged: onChanged,
          ),
        );
      },
    );
  }

  Widget _buildGraphqlPersistedQueryEditor(ApiRequest draft, HtkPalette c) {
    final error = draft.spec.body.persistedQueryIdError;
    return Row(
      children: [
        Expanded(
          flex: error == null ? 1 : 3,
          child: HtkTextField(
            key: const ValueKey('api-graphql-persisted-query'),
            controller: _persistedQueryId,
            placeholder: 'Apollo sha256Hash, e.g. 9f2c…',
            style: HtkType.dataStyle.copyWith(color: c.textPrimary),
            onChanged: (value) {
              _mutate((draft) => draft.spec.body.persistedQueryId = value);
              setState(() {});
            },
          ),
        ),
        if (error != null)
          Flexible(
            flex: 2,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x1),
              child: Text(
                error,
                key: const ValueKey('api-graphql-persisted-query-invalid'),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.end,
                style: HtkType.body.copyWith(color: c.danger, fontSize: 11),
              ),
            ),
          ),
      ],
    );
  }

  Widget _buildGraphqlQueryTab(ApiRequest draft, HtkPalette c) {
    final body = draft.spec.body;
    final monaco = _usesMonaco(draft);
    final queryEditor = monaco
        ? MonacoPane(
            key: ValueKey('api-graphql-query-${draft.id}'),
            text: body.text,
            language: 'graphql',
            controller: _monaco,
            variables: _monacoVariables(),
            graphqlSchema: _graphqlSchema?.toMonacoPayload(),
            onReady: () => _monacoReady = true,
            onChanged: () => unawaited(_flushBody()),
          )
        : _buildGraphqlFallbackEditor(
            fieldKey: const ValueKey('api-graphql-query'),
            controller: _bodyText,
            onChanged: _onBodyTextChanged,
            placeholder: 'query { viewer { id } }',
            c: c,
          );
    final variablesEditor = monaco
        ? MonacoPane(
            key: ValueKey('api-graphql-vars-${draft.id}'),
            text: body.graphqlVariables,
            language: 'json',
            controller: _graphqlMonaco,
            variables: _monacoVariables(),
            onReady: () => _graphqlMonacoReady = true,
            onChanged: () => unawaited(_flushBody()),
          )
        : _buildGraphqlFallbackEditor(
            fieldKey: const ValueKey('api-graphql-variables'),
            controller: _graphqlVariables,
            onChanged: (value) =>
                _mutate((draft) => draft.spec.body.graphqlVariables = value),
            placeholder: '{\n  "id": 1\n}',
            c: c,
            maxLines: 10,
          );
    return GraphqlQueryWorkspace(
      queryEditor: queryEditor,
      variablesEditor: variablesEditor,
      persistedQueryEditor: _buildGraphqlPersistedQueryEditor(draft, c),
      queryText: body.text,
      variablesText: body.graphqlVariables,
      persistedQueryId: body.persistedQueryId,
      selectedOperation: body.operationName,
      onSelectOperation: (value) {
        _mutate((draft) => draft.spec.body.operationName = value);
        setState(() {});
      },
      onReplaceQuery: _replaceGraphqlQuery,
      schema: _graphqlSchema,
      schemaLoading: _graphqlSchemaBusy,
      schemaError: _graphqlSchemaError,
      onRefreshSchema: _refreshGraphqlSchema,
    );
  }

  Widget _buildGraphqlSchemaTab(ApiRequest draft) {
    return GraphqlSchemaTab(
      requestId: draft.id,
      attachedUrl: draft.graphqlSchemaUrl,
      localFilePath: _localSchemaPath(draft.id),
      store: _schemaStore,
      schema: _graphqlSchema,
      loading: _graphqlSchemaBusy,
      error: _graphqlSchemaError ?? '',
      onAttachFile: _attachGraphqlSchemaFile,
      onAttachUrl: _attachGraphqlSchemaUrl,
      onUseIntrospection: _useGraphqlIntrospection,
      onRefresh: _refreshGraphqlSchema,
    );
  }

  static String _bodyModeLabel(ApiBodyMode mode) => switch (mode) {
    ApiBodyMode.none => 'None',
    ApiBodyMode.raw => 'Raw',
    ApiBodyMode.json => 'JSON',
    ApiBodyMode.base64 => 'Base64',
    ApiBodyMode.multipart => 'Multipart',
    ApiBodyMode.graphql => 'GraphQL',
  };

  Widget _buildAuthTab(ApiRequest draft, HtkPalette c) {
    final collection = widget.controller.selectedCollection;
    final inherited = collection?.auth;
    return ListView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      children: [
        const HtkLabel('Auth type'),
        const SizedBox(height: HtkSpace.x1),
        Wrap(
          spacing: 4,
          runSpacing: 4,
          children: [
            for (final type in ApiAuthType.values)
              HtkButton(
                key: ValueKey('api-auth-${type.name}'),
                label: _authLabel(type),
                kind: draft.auth.type == type
                    ? HtkButtonKind.outline
                    : HtkButtonKind.quiet,
                onPressed: () => _setAuthType(type),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x3),
        if (draft.auth.type == ApiAuthType.inherit) ...[
          Text(
            inherited == null || inherited.type == ApiAuthType.inherit
                ? 'No collection-level auth is configured; no Authorization '
                      'header is sent.'
                : 'Inherits the collection auth: ${_authLabel(inherited.type)}.',
            key: const ValueKey('api-auth-inherit-note'),
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
          if (inherited?.type == ApiAuthType.oauth2 &&
              inherited?.oauthLastRefreshAt != null)
            Padding(
              padding: const EdgeInsets.only(top: HtkSpace.x1),
              child: Text(
                _oauthRefreshSummary(inherited!),
                key: const ValueKey('api-auth-oauth-inherited-last-refresh'),
                style: HtkType.body.copyWith(
                  color: c.textTertiary,
                  fontSize: 11,
                ),
              ),
            ),
        ],
        if (draft.auth.type == ApiAuthType.session)
          Text(
            'Uses the active collection session token for requests to its '
            'allowed origins. The token is kept in secure storage and is '
            'never saved in the collection.',
            key: const ValueKey('api-auth-session-note'),
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
        if (draft.auth.type == ApiAuthType.none)
          Text(
            'No authorization header is added, even when the collection has '
            'auth. Choose Inherit to use the collection auth.',
            key: const ValueKey('api-auth-none-note'),
            style: HtkType.body.copyWith(color: c.textSecondary),
          ),
        if (draft.auth.type == ApiAuthType.basic ||
            draft.auth.type == ApiAuthType.digest) ...[
          _labelledField(
            'Username',
            key: const ValueKey('api-auth-username'),
            controller: _username,
            onChanged: (value) =>
                _mutate((draft) => draft.auth.username = value),
          ),
          _labelledField(
            'Password',
            key: const ValueKey('api-auth-password'),
            controller: _password,
            onChanged: (value) =>
                _mutate((draft) => draft.auth.password = value),
          ),
          if (draft.auth.type == ApiAuthType.digest)
            Text(
              'Digest credentials are sent in the RequestSpec auth object; '
              'the daemon computes the challenge response.',
              key: const ValueKey('api-auth-digest-note'),
              style: HtkType.body.copyWith(color: c.textTertiary),
            ),
        ],
        if (draft.auth.type == ApiAuthType.bearer)
          _labelledField(
            'Bearer token',
            key: const ValueKey('api-auth-token'),
            controller: _token,
            onChanged: (value) => _mutate((draft) => draft.auth.token = value),
          ),
        if (draft.auth.type == ApiAuthType.apiKey) ...[
          _labelledField(
            'Key name',
            key: const ValueKey('api-auth-apikey-name'),
            controller: _apiKeyName,
            onChanged: (value) =>
                _mutate((draft) => draft.auth.apiKeyName = value),
          ),
          _labelledField(
            'Key value',
            key: const ValueKey('api-auth-apikey-value'),
            controller: _apiKeyValue,
            onChanged: (value) =>
                _mutate((draft) => draft.auth.apiKeyValue = value),
          ),
          const HtkLabel('Add to'),
          const SizedBox(height: HtkSpace.x1),
          Row(
            children: [
              HtkButton(
                key: const ValueKey('api-auth-apikey-header'),
                label: 'Header',
                kind: draft.auth.apiKeyInHeader
                    ? HtkButtonKind.outline
                    : HtkButtonKind.quiet,
                onPressed: () =>
                    _mutate((draft) => draft.auth.apiKeyInHeader = true),
              ),
              const SizedBox(width: 4),
              HtkButton(
                key: const ValueKey('api-auth-apikey-query'),
                label: 'Query',
                kind: draft.auth.apiKeyInHeader
                    ? HtkButtonKind.quiet
                    : HtkButtonKind.outline,
                onPressed: () =>
                    _mutate((draft) => draft.auth.apiKeyInHeader = false),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x3),
        ],
        if (draft.auth.type == ApiAuthType.oauth2) ...[
          _labelledField(
            'Token URL',
            key: const ValueKey('api-auth-oauth-url'),
            controller: _oauthTokenUrl,
            onChanged: (value) =>
                _mutate((draft) => draft.auth.oauthTokenUrl = value),
          ),
          _labelledField(
            'Client ID',
            key: const ValueKey('api-auth-oauth-client-id'),
            controller: _oauthClientId,
            onChanged: (value) =>
                _mutate((draft) => draft.auth.oauthClientId = value),
          ),
          _labelledField(
            'Client secret',
            key: const ValueKey('api-auth-oauth-client-secret'),
            controller: _oauthClientSecret,
            onChanged: (value) =>
                _mutate((draft) => draft.auth.oauthClientSecret = value),
          ),
          _labelledField(
            'Scope',
            key: const ValueKey('api-auth-oauth-scope'),
            controller: _oauthScope,
            onChanged: (value) =>
                _mutate((draft) => draft.auth.oauthScope = value),
          ),
          const HtkLabel('Grant'),
          const SizedBox(height: HtkSpace.x1),
          Wrap(
            spacing: 4,
            runSpacing: 4,
            children: [
              HtkButton(
                key: const ValueKey('api-auth-oauth-client-credentials'),
                label: 'Client credentials',
                kind: draft.auth.oauthGrant == ApiOAuth2Grant.clientCredentials
                    ? HtkButtonKind.outline
                    : HtkButtonKind.quiet,
                onPressed: () => _mutate(
                  (draft) =>
                      draft.auth.oauthGrant = ApiOAuth2Grant.clientCredentials,
                ),
              ),
              HtkButton(
                key: const ValueKey('api-auth-oauth-password'),
                label: 'Password',
                kind: draft.auth.oauthGrant == ApiOAuth2Grant.password
                    ? HtkButtonKind.outline
                    : HtkButtonKind.quiet,
                onPressed: () => _mutate(
                  (draft) => draft.auth.oauthGrant = ApiOAuth2Grant.password,
                ),
              ),
              HtkButton(
                key: const ValueKey('api-auth-oauth-refresh-token'),
                label: 'Refresh token',
                kind: draft.auth.oauthGrant == ApiOAuth2Grant.refreshToken
                    ? HtkButtonKind.outline
                    : HtkButtonKind.quiet,
                onPressed: () => _mutate(
                  (draft) =>
                      draft.auth.oauthGrant = ApiOAuth2Grant.refreshToken,
                ),
              ),
            ],
          ),
          if (draft.auth.oauthGrant == ApiOAuth2Grant.password) ...[
            const SizedBox(height: HtkSpace.x2),
            _labelledField(
              'Resource username',
              key: const ValueKey('api-auth-oauth-username'),
              controller: _username,
              onChanged: (value) =>
                  _mutate((draft) => draft.auth.username = value),
            ),
            _labelledField(
              'Resource password',
              key: const ValueKey('api-auth-oauth-password-value'),
              controller: _password,
              onChanged: (value) =>
                  _mutate((draft) => draft.auth.password = value),
            ),
          ],
          if (draft.auth.oauthGrant == ApiOAuth2Grant.refreshToken) ...[
            const SizedBox(height: HtkSpace.x2),
            _labelledField(
              'Refresh token',
              key: const ValueKey('api-auth-oauth-refresh-token-value'),
              controller: _oauthRefreshToken,
              obscureText: true,
              onChanged: (value) =>
                  _mutate((draft) => draft.auth.oauthRefreshToken = value),
            ),
            Text(
              'The refresh token is exchanged on Send for a new access token '
              'with grant_type=refresh_token. It is stored with the client '
              'secret in the collection document; it is never logged.',
              key: const ValueKey('api-auth-oauth-refresh-note'),
              style: HtkType.body.copyWith(color: c.textTertiary),
            ),
          ],
          if (draft.auth.oauthLastRefreshAt != null)
            Padding(
              padding: const EdgeInsets.only(top: HtkSpace.x1),
              child: Text(
                _oauthRefreshSummary(draft.auth),
                key: const ValueKey('api-auth-oauth-last-refresh'),
                style: HtkType.body.copyWith(color: c.textTertiary),
              ),
            ),
          const SizedBox(height: HtkSpace.x2),
          Text(
            'The token is requested on Send with the form-urlencoded '
            'RequestSpec and cached in memory until expires_in.',
            style: HtkType.body.copyWith(color: c.textTertiary),
          ),
        ],
      ],
    );
  }

  static String _oauthRefreshSummary(ApiAuth auth) {
    final refreshed = _formatCommentTime(auth.oauthLastRefreshAt!);
    final expires = auth.oauthAccessTokenExpiresAt;
    return expires == null
        ? 'Last token refresh: $refreshed.'
        : 'Last token refresh: $refreshed · access token expires '
              '${_formatCommentTime(expires)}.';
  }

  static String _authLabel(ApiAuthType type) => switch (type) {
    ApiAuthType.inherit => 'Inherit',
    ApiAuthType.session => 'Session',
    ApiAuthType.none => 'None',
    ApiAuthType.basic => 'Basic',
    ApiAuthType.bearer => 'Bearer',
    ApiAuthType.apiKey => 'API key',
    ApiAuthType.oauth2 => 'OAuth 2.0',
    ApiAuthType.digest => 'Digest',
  };

  String get _commentAuthor {
    final name =
        Platform.environment['USER'] ??
        Platform.environment['USERNAME'] ??
        Platform.environment['LOGNAME'];
    final trimmed = name?.trim() ?? '';
    return trimmed.isEmpty ? 'You' : trimmed;
  }

  void _addComment() {
    final text = _commentText.text.trim();
    if (text.isEmpty) return;
    _mutate(
      (draft) =>
          draft.comments.add(ApiComment(author: _commentAuthor, text: text)),
    );
    _commentText.clear();
    setState(() {});
  }

  void _deleteComment(ApiComment comment) {
    _mutate(
      (draft) => draft.comments.removeWhere((item) => item.id == comment.id),
    );
    setState(() {});
  }

  Widget _buildCommentsTab(ApiRequest draft, HtkPalette c) {
    return ListView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      children: [
        Row(
          children: [
            Text(
              'Team comments',
              style: HtkType.title.copyWith(color: c.textPrimary),
            ),
            const Spacer(),
            Text(
              '${draft.comments.length}',
              key: const ValueKey('api-comments-count'),
              style: HtkType.numeric.copyWith(color: c.textTertiary),
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x1),
        Text(
          'Portable notes saved with this request and included in collection '
          'exports and redacted share reports.',
          style: HtkType.body.copyWith(color: c.textTertiary, fontSize: 11),
        ),
        const SizedBox(height: HtkSpace.x2),
        if (draft.comments.isEmpty)
          Container(
            key: const ValueKey('api-comments-empty'),
            padding: const EdgeInsets.all(HtkSpace.x2),
            decoration: BoxDecoration(
              color: c.surface,
              border: Border.all(color: c.hairline),
              borderRadius: const BorderRadius.all(HtkRadius.control),
            ),
            child: Text(
              'No team comments yet.',
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
          ),
        for (final comment in draft.comments)
          _CommentCard(
            key: ValueKey('api-comment-${comment.id}'),
            comment: comment,
            onDelete: () => _deleteComment(comment),
          ),
        const SizedBox(height: HtkSpace.x2),
        Container(
          decoration: BoxDecoration(
            color: c.canvas,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
          child: HtkTextField(
            key: const ValueKey('api-comment-input'),
            controller: _commentText,
            placeholder: 'Add a note for your team…',
            maxLines: 4,
            minHeight: 76,
            onChanged: (_) => setState(() {}),
            onSubmitted: (_) => _addComment(),
          ),
        ),
        const SizedBox(height: HtkSpace.x1),
        Row(
          children: [
            Expanded(
              child: Text(
                'Adding as $_commentAuthor',
                key: const ValueKey('api-comment-author'),
                style: HtkType.body.copyWith(
                  color: c.textTertiary,
                  fontSize: 11,
                ),
              ),
            ),
            HtkButton(
              key: const ValueKey('api-comment-add'),
              label: 'Add comment',
              icon: HtkIcon.chevronRight,
              kind: HtkButtonKind.signal,
              onPressed: _commentText.text.trim().isEmpty ? null : _addComment,
            ),
          ],
        ),
      ],
    );
  }

  Widget _buildSettingsTab(ApiRequest draft, HtkPalette c) {
    final settings = draft.spec.settings;
    return ListView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: _labelledField(
                'Timeout (ms)',
                key: const ValueKey('api-timeout'),
                controller: _timeout,
                onChanged: _onTimeoutChanged,
              ),
            ),
            const SizedBox(width: HtkSpace.x3),
            Expanded(
              child: _labelledField(
                'Max redirects',
                key: const ValueKey('api-max-redirects'),
                controller: _maxRedirects,
                onChanged: _onMaxRedirectsChanged,
              ),
            ),
          ],
        ),
        const SizedBox(height: HtkSpace.x2),
        _toggleRow(
          key: const ValueKey('api-follow-redirects'),
          label: 'Follow redirects',
          value: settings.followRedirects,
          onChanged: (value) =>
              _mutate((draft) => draft.spec.settings.followRedirects = value),
        ),
        _toggleRow(
          key: const ValueKey('api-verify-tls'),
          label: 'Verify TLS certificates',
          value: settings.verifyTls,
          onChanged: (value) =>
              _mutate((draft) => draft.spec.settings.verifyTls = value),
        ),
        _toggleRow(
          key: const ValueKey('api-cookies'),
          label: 'Cookie jar (per collection)',
          value: settings.cookies,
          onChanged: (value) =>
              _mutate((draft) => draft.spec.settings.cookies = value),
        ),
        _toggleRow(
          key: const ValueKey('api-attach-local-cookies'),
          label: 'Attach local cookie jar',
          value: settings.attachLocalCookieJar,
          onChanged: (value) => _mutate(
            (draft) => draft.spec.settings.attachLocalCookieJar = value,
          ),
        ),
        Text(
          'Adds active cookies from ~/.htk/cookies.json when the request has '
          'no Cookie header. Off by default; explicit Cookie headers win.',
          key: const ValueKey('api-attach-local-cookies-note'),
          style: HtkType.body.copyWith(color: c.textTertiary, fontSize: 11),
        ),
        const SizedBox(height: HtkSpace.x1),
        Row(
          children: [
            const HtkLabel('Cookie context'),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: Text(
                widget.controller.selectedCollection?.id ?? '—',
                key: const ValueKey('api-context-id'),
                style: HtkType.numeric.copyWith(color: c.textSecondary),
              ),
            ),
          ],
        ),
        Text(
          'context_id travels in the RequestSpec so the daemon can keep a '
          'cookie jar per collection.',
          style: HtkType.body.copyWith(color: c.textTertiary, fontSize: 11),
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('HTTP version'),
        const SizedBox(height: HtkSpace.x1),
        Wrap(
          spacing: 4,
          children: [
            for (final version in apiHttpVersions)
              HtkButton(
                key: ValueKey('api-http-version-$version'),
                label: version,
                kind: settings.httpVersion == version
                    ? HtkButtonKind.outline
                    : HtkButtonKind.quiet,
                onPressed: () => _setHttpVersion(version),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x3),
        const Hairline(),
        const SizedBox(height: HtkSpace.x3),
        _buildPluginsSettings(draft, c),
        const SizedBox(height: HtkSpace.x3),
        Text(
          'Settings travel in the RequestSpec. Timeout 1–600000 ms, '
          'redirects 0–50.',
          style: HtkType.body.copyWith(color: c.textTertiary),
        ),
      ],
    );
  }

  Widget _buildPluginsSettings(ApiRequest draft, HtkPalette c) {
    return Column(
      key: const ValueKey('api-plugins-settings'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            const HtkLabel('Plugins'),
            const Spacer(),
            if (_pluginsLoading)
              Text(
                'Loading…',
                key: const ValueKey('api-plugins-loading'),
                style: HtkType.numeric.copyWith(color: c.textTertiary),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x1),
        Text(
          'Opt-in transforms run local user-authored JavaScript against the '
          'real request or response, including headers and bodies. Nothing '
          'runs unless it is selected for this request. The exchange hook '
          'remains a separate manual action.',
          key: const ValueKey('api-plugins-note'),
          style: HtkType.body.copyWith(color: c.textTertiary),
        ),
        if (_pluginsError != null) ...[
          const SizedBox(height: HtkSpace.x1),
          Text(
            _pluginsError!,
            key: const ValueKey('api-plugins-error'),
            style: HtkType.numeric.copyWith(color: c.danger),
          ),
        ],
        const SizedBox(height: HtkSpace.x2),
        _buildPluginHookGroup(
          c,
          hook: requestHookId,
          title: 'Request transforms',
          detail: 'Run in order before the request is sent.',
          selectedIds: draft.requestPluginIds,
          onChanged: (id, selected) =>
              _setPluginSelection(draft, requestHookId, id, selected),
        ),
        const SizedBox(height: HtkSpace.x2),
        _buildPluginHookGroup(
          c,
          hook: responseHookId,
          title: 'Response transforms',
          detail: 'Run after the response arrives, before assertions.',
          selectedIds: draft.responsePluginIds,
          onChanged: (id, selected) =>
              _setPluginSelection(draft, responseHookId, id, selected),
        ),
      ],
    );
  }

  Widget _buildPluginHookGroup(
    HtkPalette c, {
    required String hook,
    required String title,
    required String detail,
    required List<String> selectedIds,
    required void Function(String id, bool selected) onChanged,
  }) {
    final plugins = _pluginsForHook(hook);
    final availableIds = {for (final plugin in plugins) plugin.id};
    final missing = [
      for (final id in selectedIds)
        if (!availableIds.contains(id)) id,
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(title, style: HtkType.bodyMedium.copyWith(color: c.textSecondary)),
        const SizedBox(height: 2),
        Text(detail, style: HtkType.numeric.copyWith(color: c.textTertiary)),
        const SizedBox(height: HtkSpace.x1),
        if (!_pluginsLoading && _pluginsError == null && plugins.isEmpty)
          Text(
            'No enabled plugin declares the "$hook" hook. Add one in '
            'Settings → Plugins.',
            key: ValueKey('api-plugins-empty-$hook'),
            style: HtkType.body.copyWith(color: c.textTertiary),
          )
        else
          for (final plugin in plugins)
            Container(
              key: ValueKey('api-plugin-row-$hook-${plugin.id}'),
              margin: const EdgeInsets.only(bottom: HtkSpace.x1),
              padding: const EdgeInsets.symmetric(
                horizontal: HtkSpace.x2,
                vertical: 6,
              ),
              decoration: BoxDecoration(
                color: c.canvas,
                border: Border.all(color: c.hairline),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          plugin.name,
                          style: HtkType.body.copyWith(color: c.textPrimary),
                        ),
                        if (plugin.description.isNotEmpty)
                          Text(
                            plugin.description,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: HtkType.numeric.copyWith(
                              color: c.textTertiary,
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                  HtkToggle(
                    key: ValueKey('api-plugin-$hook-${plugin.id}'),
                    value: selectedIds.contains(plugin.id),
                    semanticLabel: 'Run ${plugin.name} on $hook',
                    onChanged: (selected) => onChanged(plugin.id, selected),
                  ),
                ],
              ),
            ),
        if (missing.isNotEmpty)
          Text(
            'Selected plugin(s) missing or disabled: ${missing.join(', ')}. '
            'Sending will stop with an error until the selection is cleared.',
            key: ValueKey('api-plugins-missing-$hook'),
            style: HtkType.numeric.copyWith(color: c.warn),
          ),
      ],
    );
  }

  void _setPluginSelection(
    ApiRequest draft,
    String hook,
    String pluginId,
    bool selected,
  ) {
    _mutate((draft) {
      final ids = hook == requestHookId
          ? List<String>.of(draft.requestPluginIds)
          : List<String>.of(draft.responsePluginIds);
      ids.remove(pluginId);
      if (selected) ids.add(pluginId);
      if (hook == requestHookId) {
        draft.requestPluginIds = ids;
      } else {
        draft.responsePluginIds = ids;
      }
    });
  }

  Widget _labelledField(
    String label, {
    required Key key,
    required TextEditingController controller,
    required ValueChanged<String> onChanged,
    bool obscureText = false,
  }) {
    final c = HtkTheme.of(context).c;
    Widget field = HtkTextField(
      key: key,
      controller: controller,
      onChanged: onChanged,
      obscureText: obscureText,
    );
    if (controller is VariableTextEditingController) {
      field = ApiVariableHover(
        controller: controller,
        variables: _variables,
        onChanged: onChanged,
        child: field,
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        HtkLabel(label),
        const SizedBox(height: HtkSpace.x1),
        Container(
          decoration: BoxDecoration(
            color: c.canvas,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
          child: field,
        ),
        const SizedBox(height: HtkSpace.x3),
      ],
    );
  }

  Widget _toggleRow({
    required Key key,
    required String label,
    required bool value,
    required ValueChanged<bool> onChanged,
  }) {
    final c = HtkTheme.of(context).c;
    return SizedBox(
      height: 34,
      child: Row(
        children: [
          Expanded(
            child: Text(
              label,
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
          ),
          HtkToggle(
            key: key,
            value: value,
            semanticLabel: label,
            onChanged: onChanged,
          ),
        ],
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Overlays
  // -------------------------------------------------------------------------

  Widget _buildPromptOverlay(HtkPalette c) {
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-prompt'),
            width: 380,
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
                  _promptTitle!,
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: HtkSpace.x3),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
                  child: HtkTextField(
                    key: const ValueKey('api-prompt-input'),
                    controller: _prompt,
                    autofocus: true,
                    selectAllOnDoubleTap: true,
                    onSubmitted: (_) => _applyPrompt(),
                    onCancel: _closePrompt,
                  ),
                ),
                const SizedBox(height: HtkSpace.x3),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    HtkButton(
                      key: const ValueKey('api-prompt-cancel'),
                      label: 'Cancel',
                      onPressed: _closePrompt,
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-prompt-save'),
                      label: _promptApplyLabel ?? 'Save',
                      kind: HtkButtonKind.signal,
                      onPressed: _applyPrompt,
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

  Widget _buildExportOverlay(HtkPalette c) {
    final collection = widget.controller.selectedCollection;
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-export-panel'),
            width: 460,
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
                  'Export collection',
                  style: HtkType.title.copyWith(color: c.textPrimary),
                ),
                const SizedBox(height: HtkSpace.x2),
                Text(
                  collection == null
                      ? 'Select a collection first.'
                      : 'Write "${collection.name}" as a Postman v2.1 document '
                            'to ${_exportDirectoryLabel(c)} as '
                            '${apiPostmanFileName(collection.name)}?',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x4),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    HtkButton(
                      key: const ValueKey('api-export-cancel'),
                      label: 'Cancel',
                      onPressed: _exportBusy
                          ? null
                          : () => setState(() => _exportOpen = false),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-export-confirm'),
                      label: _exportBusy ? 'Exporting…' : 'Export',
                      icon: HtkIcon.chevronRight,
                      kind: HtkButtonKind.signal,
                      onPressed: collection == null || _exportBusy
                          ? null
                          : () => unawaited(_runExport()),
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

  String _exportDirectoryLabel(HtkPalette c) =>
      widget.controller.downloadDirectory ?? '~/Downloads';
}

// ---------------------------------------------------------------------------
// Reusable rows and editors
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Response pane
// ---------------------------------------------------------------------------

class _ApiResponsePane extends StatefulWidget {
  const _ApiResponsePane({
    super.key,
    required this.controller,
    required this.transformStatus,
    required this.graphqlSchema,
  });

  final ApiWorkspaceController controller;
  final ValueListenable<String?> transformStatus;
  final ValueListenable<GraphqlSchema?> graphqlSchema;

  @override
  State<_ApiResponsePane> createState() => _ApiResponsePaneState();
}

class _ApiResponsePaneState extends State<_ApiResponsePane> {
  _ResponseTab _responseTab = _ResponseTab.body;
  BodyInspectorView? _bodyInspector;
  Uint8List? _bodyBytes;
  String? _bodyContentType;
  String? _bodyDirectory;

  @override
  void initState() {
    super.initState();
    widget.controller.responseRevision.addListener(_onResponseChanged);
  }

  @override
  void didUpdateWidget(_ApiResponsePane oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.responseRevision.removeListener(_onResponseChanged);
      widget.controller.responseRevision.addListener(_onResponseChanged);
      _bodyInspector = null;
      _bodyBytes = null;
      _bodyContentType = null;
      _bodyDirectory = null;
    }
  }

  @override
  void dispose() {
    widget.controller.responseRevision.removeListener(_onResponseChanged);
    super.dispose();
  }

  void _onResponseChanged() {
    if (!mounted) return;
    setState(() {});
  }

  /// Reuse the exact inspector widget instance while the body and its display
  /// inputs are unchanged so unrelated pane repaints do not re-decode it.
  Widget _bodyInspectorFor(ApiResponseView response) {
    final contentType = response.headerValue('content-type');
    final directory = widget.controller.downloadDirectory;
    if (_bodyInspector == null ||
        !identical(_bodyBytes, response.body) ||
        _bodyContentType != contentType ||
        _bodyDirectory != directory) {
      _bodyBytes = response.body;
      _bodyContentType = contentType;
      _bodyDirectory = directory;
      _bodyInspector = BodyInspectorView(
        key: const ValueKey('api-response-body'),
        bytes: response.body,
        contentType: contentType,
        saveDirectory: directory,
      );
    }
    return _bodyInspector!;
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final controller = widget.controller;
    final response = controller.response;
    return Container(
      key: const ValueKey('api-response'),
      color: c.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            height: 36,
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            color: c.surface,
            child: Row(
              children: [
                const HtkLabel('Response'),
                if (response != null) ...[
                  const SizedBox(width: HtkSpace.x2),
                  StatusCode(response.status),
                  const SizedBox(width: HtkSpace.x2),
                  Text(
                    '${response.durationMs} ms',
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                  Text(
                    describeBytes(response.body.length),
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                  if (response.protocol.isNotEmpty) ...[
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      response.protocol.toUpperCase(),
                      style: HtkType.pill.copyWith(color: c.info),
                    ),
                  ],
                  if (response.redirectCount > 0) ...[
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      '${response.redirectCount} redirects',
                      style: HtkType.numeric.copyWith(color: c.textTertiary),
                    ),
                  ],
                ],
                const Spacer(),
                if (response != null) ...[
                  HtkButton(
                    key: const ValueKey('api-response-copy-url'),
                    label: 'Copy URL',
                    icon: HtkIcon.copy,
                    onPressed: () => unawaited(
                      Clipboard.setData(
                        ClipboardData(
                          text: response.finalUrl.isEmpty
                              ? ''
                              : response.finalUrl,
                        ),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
          const Hairline(),
          ApiSessionPanel(
            key: const ValueKey('api-session-panel'),
            controller: controller,
          ),
          ValueListenableBuilder<String?>(
            valueListenable: widget.transformStatus,
            builder: (context, status, _) {
              if (status != null &&
                  !controller.sending &&
                  controller.sendError == null) {
                return _InlineNotice(
                  key: const ValueKey('api-plugin-transform-status'),
                  color: c.info,
                  text: status,
                );
              }
              return const SizedBox.shrink();
            },
          ),
          if (controller.sending)
            Expanded(
              child: Center(
                child: Text(
                  'Sending…',
                  key: const ValueKey('api-sending'),
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
              ),
            )
          else if (controller.sendError != null)
            Expanded(
              child: _ResponseError(
                key: const ValueKey('api-response-error'),
                message: controller.sendError!,
              ),
            )
          else if (response == null)
            const Expanded(
              child: _EmptyPane(
                key: ValueKey('api-response-empty'),
                title: 'No response yet',
                detail: 'Send the request to see status, headers and body.',
              ),
            )
          else ...[
            if (response.error.isNotEmpty)
              _InlineNotice(
                key: const ValueKey('api-response-transport-error'),
                color: c.danger,
                text: response.error,
              ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
              child: Row(
                children: [
                  HtkTab(
                    key: const ValueKey('api-response-tab-body'),
                    label: 'Body',
                    selected: _responseTab == _ResponseTab.body,
                    onTap: () =>
                        setState(() => _responseTab = _ResponseTab.body),
                  ),
                  const SizedBox(width: HtkSpace.x4),
                  HtkTab(
                    key: const ValueKey('api-response-tab-headers'),
                    label: 'Headers',
                    count: response.headers.length,
                    selected: _responseTab == _ResponseTab.headers,
                    onTap: () =>
                        setState(() => _responseTab = _ResponseTab.headers),
                  ),
                  const SizedBox(width: HtkSpace.x4),
                  HtkTab(
                    key: const ValueKey('api-response-tab-trailers'),
                    label: 'Trailers',
                    count: response.trailers.length,
                    selected: _responseTab == _ResponseTab.trailers,
                    onTap: () =>
                        setState(() => _responseTab = _ResponseTab.trailers),
                  ),
                ],
              ),
            ),
            const Hairline(),
            Expanded(
              child: switch (_responseTab) {
                _ResponseTab.body => Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    _ApiGraphqlResponseSummarySlot(
                      controller: controller,
                      schema: widget.graphqlSchema,
                    ),
                    Expanded(child: _bodyInspectorFor(response)),
                  ],
                ),
                _ResponseTab.headers => _HeaderTable(
                  key: const ValueKey('api-response-headers'),
                  headers: response.headers,
                ),
                _ResponseTab.trailers =>
                  response.trailers.isEmpty
                      ? const _EmptyPane(
                          title: 'No trailers',
                          detail: 'The response ended without HTTP trailers.',
                        )
                      : _HeaderTable(
                          key: const ValueKey('api-response-trailers'),
                          headers: response.trailers,
                        ),
              },
            ),
          ],
        ],
      ),
    );
  }
}

/// Renders the GraphQL response summary only when the selected draft is a
/// GraphQL request and a response exists. It listens to draft/schema changes
/// itself so typing in unrelated request fields never rebuilds it.
class _ApiGraphqlResponseSummarySlot extends StatefulWidget {
  const _ApiGraphqlResponseSummarySlot({
    required this.controller,
    required this.schema,
  });

  final ApiWorkspaceController controller;
  final ValueListenable<GraphqlSchema?> schema;

  @override
  State<_ApiGraphqlResponseSummarySlot> createState() =>
      _ApiGraphqlResponseSummarySlotState();
}

class _ApiGraphqlResponseSummarySlotState
    extends State<_ApiGraphqlResponseSummarySlot> {
  ApiResponseView? _validatedResponse;
  GraphqlSchema? _validatedSchema;
  String? _validatedQuery;
  String? _validatedOperationName;
  GraphqlResponseValidation? _validation;

  String? _observedDraftId;
  bool _observedVisible = false;
  String? _observedQuery;
  String? _observedOperationName;

  @override
  void initState() {
    super.initState();
    widget.controller.builderRevision.addListener(_onDraftChanged);
    widget.schema.addListener(_onSchemaChanged);
    _captureDraftState();
  }

  @override
  void didUpdateWidget(_ApiGraphqlResponseSummarySlot oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.builderRevision.removeListener(_onDraftChanged);
      widget.controller.builderRevision.addListener(_onDraftChanged);
      _captureDraftState();
    }
    if (oldWidget.schema != widget.schema) {
      oldWidget.schema.removeListener(_onSchemaChanged);
      widget.schema.addListener(_onSchemaChanged);
    }
  }

  @override
  void dispose() {
    widget.controller.builderRevision.removeListener(_onDraftChanged);
    widget.schema.removeListener(_onSchemaChanged);
    super.dispose();
  }

  void _captureDraftState() {
    final draft = widget.controller.selectedDraft;
    final visible = draft?.spec.body.mode == ApiBodyMode.graphql;
    _observedDraftId = draft?.id;
    _observedVisible = visible;
    _observedQuery = visible ? draft!.spec.body.text : null;
    _observedOperationName = visible
        ? draft!.spec.body.effectiveOperationName
        : null;
  }

  void _onDraftChanged() {
    if (!mounted) return;
    final draft = widget.controller.selectedDraft;
    final visible = draft?.spec.body.mode == ApiBodyMode.graphql;
    final id = draft?.id;
    final query = visible ? draft!.spec.body.text : null;
    final operationName = visible
        ? draft!.spec.body.effectiveOperationName
        : null;
    if (visible == _observedVisible &&
        id == _observedDraftId &&
        query == _observedQuery &&
        operationName == _observedOperationName) {
      return;
    }
    _observedDraftId = id;
    _observedVisible = visible;
    _observedQuery = query;
    _observedOperationName = operationName;
    setState(() {});
  }

  void _onSchemaChanged() {
    if (!mounted || !_observedVisible) return;
    setState(() {});
  }

  GraphqlResponseValidation _validationFor(
    ApiResponseView response,
    ApiRequest draft,
  ) {
    final query = draft.spec.body.text;
    final operationName = draft.spec.body.effectiveOperationName;
    final schema = widget.schema.value;
    if (_validation == null ||
        !identical(_validatedResponse, response) ||
        _validatedSchema != schema ||
        _validatedQuery != query ||
        _validatedOperationName != operationName) {
      _validation = validateGraphqlResponse(
        status: response.status,
        body: response.body,
        schema: schema,
        query: query,
        operationName: operationName.isEmpty ? null : operationName,
      );
      _validatedResponse = response;
      _validatedSchema = schema;
      _validatedQuery = query;
      _validatedOperationName = operationName;
    }
    return _validation!;
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final draft = controller.selectedDraft;
    final response = controller.response;
    if (draft == null ||
        draft.spec.body.mode != ApiBodyMode.graphql ||
        response == null) {
      return const SizedBox.shrink();
    }
    return GraphqlResponseSummary(
      key: ValueKey('api-graphql-response-${draft.id}'),
      validation: _validationFor(response, draft),
    );
  }
}

class _NewMenuItem extends StatefulWidget {
  const _NewMenuItem({
    super.key,
    required this.icon,
    required this.label,
    this.onTap,
    this.enabled = true,
    this.trailing,
    this.iconRotateQuarterTurns = 0,
  });

  final HtkIcon icon;
  final String label;
  final VoidCallback? onTap;
  final bool enabled;
  final Widget? trailing;
  final int iconRotateQuarterTurns;

  @override
  State<_NewMenuItem> createState() => _NewMenuItemState();
}

class _NewMenuItemState extends State<_NewMenuItem> {
  bool _hovered = false;
  bool _focused = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final enabled = widget.enabled && widget.onTap != null;
    final row = MouseRegion(
      cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: enabled ? widget.onTap : null,
        child: Container(
          height: 28,
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
          decoration: BoxDecoration(
            color: enabled && _hovered ? c.raised : const Color(0x00000000),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: Row(
            children: [
              RotatedBox(
                quarterTurns: widget.iconRotateQuarterTurns,
                child: HtkGlyph(
                  widget.icon,
                  size: 14,
                  color: enabled ? c.textSecondary : c.textTertiary,
                ),
              ),
              const SizedBox(width: HtkSpace.x2),
              Expanded(
                child: Text(
                  widget.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: HtkType.body.copyWith(
                    color: enabled ? c.textPrimary : c.textTertiary,
                  ),
                ),
              ),
              if (widget.trailing != null) ...[
                const SizedBox(width: HtkSpace.x1),
                widget.trailing!,
              ],
            ],
          ),
        ),
      ),
    );
    return Semantics(
      button: true,
      enabled: enabled,
      label: widget.label,
      child: Focus(
        canRequestFocus: enabled,
        onFocusChange: (value) => setState(() => _focused = value),
        onKeyEvent: (_, event) =>
            htkActivateOnKey(event, enabled ? widget.onTap : null),
        child: HtkFocusRing(visible: _focused, inset: true, child: row),
      ),
    );
  }
}

class _ApiSidebar extends StatefulWidget {
  const _ApiSidebar({
    super.key,
    required this.controller,
    required this.exportNotice,
    required this.onOpenEnvironmentPanel,
    required this.onOpenImport,
    required this.onOpenExport,
    required this.onOpenTeamBundle,
    required this.onNewCollection,
    required this.onNewHttpRequest,
    required this.onNewGraphqlRequest,
    required this.onAddFolder,
    required this.onOpenGrpcStream,
    required this.onOpenGrpcBidi,
    required this.onRenameSelection,
    required this.onDeleteSelection,
    required this.onHistoryReopened,
  });

  final ApiWorkspaceController controller;
  final ValueListenable<({String? status, String? error})> exportNotice;
  final VoidCallback onOpenEnvironmentPanel;
  final VoidCallback onOpenImport;
  final VoidCallback onOpenExport;
  final VoidCallback onOpenTeamBundle;
  final VoidCallback onNewCollection;
  final VoidCallback onNewHttpRequest;
  final VoidCallback onNewGraphqlRequest;
  final VoidCallback onAddFolder;
  final VoidCallback onOpenGrpcStream;
  final VoidCallback onOpenGrpcBidi;
  final VoidCallback onRenameSelection;
  final VoidCallback onDeleteSelection;
  final VoidCallback onHistoryReopened;

  @override
  State<_ApiSidebar> createState() => _ApiSidebarState();
}

class _ApiSidebarState extends State<_ApiSidebar> {
  _SidebarTab _sidebarTab = _SidebarTab.collections;
  bool _newMenuOpen = false;
  _NewMenuPage _newMenuPage = _NewMenuPage.root;
  final Object _newMenuGroup = Object();
  final TextEditingController _search = TextEditingController();
  final Set<String> _expanded = {};

  @override
  void initState() {
    super.initState();
    widget.controller.sidebarRevision.addListener(_onControllerChanged);
    _ensureExpanded();
  }

  @override
  void didUpdateWidget(_ApiSidebar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.sidebarRevision.removeListener(_onControllerChanged);
      widget.controller.sidebarRevision.addListener(_onControllerChanged);
      _ensureExpanded();
    }
  }

  @override
  void dispose() {
    widget.controller.sidebarRevision.removeListener(_onControllerChanged);
    _search.dispose();
    super.dispose();
  }

  void _ensureExpanded() {
    final controller = widget.controller;
    if (controller.collections.isNotEmpty &&
        _expanded.isEmpty &&
        controller.selectedCollection != null) {
      _expanded.add(controller.selectedCollection!.id);
    }
  }

  void _onControllerChanged() {
    if (!mounted) return;
    _ensureExpanded();
    setState(() {});
  }

  void _toggleExpanded(String id) {
    setState(() {
      if (!_expanded.add(id)) _expanded.remove(id);
    });
  }

  // -------------------------------------------------------------------------
  // Sidebar
  // -------------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final controller = widget.controller;
    return Container(
      color: c.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(
              HtkSpace.x3,
              HtkSpace.x2,
              HtkSpace.x3,
              HtkSpace.x1,
            ),
            child: Row(
              children: [
                const HtkLabel('API'),
                const SizedBox(width: HtkSpace.x2),
                StatusDot(
                  color: controller.connected ? c.signal : c.textTertiary,
                ),
                const SizedBox(width: 5),
                Text(
                  controller.connected ? 'connected' : 'offline',
                  key: const ValueKey('api-connection'),
                  style: HtkType.numeric.copyWith(
                    color: controller.connected
                        ? c.textSecondary
                        : c.textTertiary,
                  ),
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              HtkSpace.x2,
              0,
              HtkSpace.x2,
              HtkSpace.x1,
            ),
            child: GestureDetector(
              key: const ValueKey('api-environment-selector'),
              behavior: HitTestBehavior.opaque,
              onTap: widget.onOpenEnvironmentPanel,
              child: Container(
                height: 28,
                padding: const EdgeInsets.symmetric(horizontal: 6),
                decoration: BoxDecoration(
                  color: c.canvas,
                  border: Border.all(color: c.hairline),
                  borderRadius: const BorderRadius.all(HtkRadius.control),
                ),
                child: Row(
                  children: [
                    HtkGlyph(HtkIcon.globe, size: 12, color: c.textTertiary),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        controller.activeEnvironment?.name ??
                            (controller.globals.variables.isEmpty
                                ? 'No environment'
                                : 'Globals · '
                                      '${controller.globals.variables.length}'),
                        key: const ValueKey('api-environment-name'),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: HtkType.bodyMedium.copyWith(
                          color:
                              controller.activeEnvironment == null &&
                                  controller.globals.variables.isEmpty
                              ? c.textTertiary
                              : c.textPrimary,
                        ),
                      ),
                    ),
                    if (controller.activeEnvironment != null)
                      Text(
                        '${controller.activeEnvironment!.variables.length}',
                        style: HtkType.numeric.copyWith(color: c.textTertiary),
                      )
                    else if (controller.globals.variables.isNotEmpty)
                      Text(
                        '${controller.globals.variables.length}',
                        style: HtkType.numeric.copyWith(color: c.textTertiary),
                      ),
                    const SizedBox(width: 4),
                    HtkGlyph(
                      HtkIcon.chevronRight,
                      size: 10,
                      color: c.textTertiary,
                    ),
                  ],
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x3),
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: [
                  HtkTab(
                    key: const ValueKey('api-sidebar-collections'),
                    label: 'Collections',
                    selected: _sidebarTab == _SidebarTab.collections,
                    onTap: () => _setSidebarTab(_SidebarTab.collections),
                  ),
                  const SizedBox(width: HtkSpace.x4),
                  HtkTab(
                    key: const ValueKey('api-sidebar-history'),
                    label: 'History',
                    count: controller.historyTotal == 0
                        ? null
                        : controller.historyTotal,
                    selected: _sidebarTab == _SidebarTab.history,
                    onTap: () {
                      _setSidebarTab(_SidebarTab.history);
                      unawaited(controller.loadHistory());
                    },
                  ),
                  const SizedBox(width: HtkSpace.x4),
                  HtkTab(
                    key: const ValueKey('api-sidebar-runner'),
                    label: 'Runner',
                    selected: _sidebarTab == _SidebarTab.runner,
                    onTap: () => _setSidebarTab(_SidebarTab.runner),
                  ),
                ],
              ),
            ),
          ),
          const Hairline(),
          if (!controller.connected)
            _InlineNotice(
              key: const ValueKey('api-offline'),
              color: c.warn,
              text:
                  'Offline — connect to the daemon to load and save '
                  'collections. Drafts stay local.',
            ),
          Expanded(
            child: switch (_sidebarTab) {
              _SidebarTab.collections => _buildCollections(c),
              _SidebarTab.history => _buildHistory(c),
              _SidebarTab.runner => ApiRunnerView(controller: controller),
            },
          ),
          if (controller.importWarnings.isNotEmpty)
            _InlineNotice(
              key: const ValueKey('api-import-warnings'),
              color: c.warn,
              text: controller.importWarnings.join('\n'),
            ),
          ValueListenableBuilder<({String? status, String? error})>(
            valueListenable: widget.exportNotice,
            builder: (context, notice, _) {
              if (notice.status == null && notice.error == null) {
                return const SizedBox.shrink();
              }
              return Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (notice.status != null)
                    _InlineNotice(
                      key: const ValueKey('api-export-status'),
                      color: c.signal,
                      text: notice.status!,
                    ),
                  if (notice.error != null)
                    _InlineNotice(
                      key: const ValueKey('api-export-error'),
                      color: c.danger,
                      text: notice.error!,
                    ),
                ],
              );
            },
          ),
        ],
      ),
    );
  }

  void _closeNewMenu() {
    if (!_newMenuOpen && _newMenuPage == _NewMenuPage.root) return;
    setState(() {
      _newMenuOpen = false;
      _newMenuPage = _NewMenuPage.root;
    });
  }

  void _toggleNewMenu() {
    setState(() {
      _newMenuOpen = !_newMenuOpen;
      _newMenuPage = _NewMenuPage.root;
    });
  }

  void _activateMenuItem(VoidCallback action) {
    setState(() {
      _newMenuOpen = false;
      _newMenuPage = _NewMenuPage.root;
    });
    action();
  }

  void _onNewMenuTapOutside(PointerDownEvent event) {
    if (!_newMenuOpen) return;
    _closeNewMenu();
  }

  void _setSidebarTab(_SidebarTab tab) {
    setState(() {
      _sidebarTab = tab;
      _newMenuOpen = false;
      _newMenuPage = _NewMenuPage.root;
    });
  }

  Widget _buildNewMenu(HtkPalette c) {
    final controller = widget.controller;
    final items = _newMenuPage == _NewMenuPage.grpc
        ? <Widget>[
            _NewMenuItem(
              key: const ValueKey('api-new-grpc-stream'),
              icon: HtkIcon.stream,
              label: 'Server streaming',
              enabled: controller.canStreamApi,
              onTap: controller.canStreamApi
                  ? () => _activateMenuItem(widget.onOpenGrpcStream)
                  : null,
            ),
            _NewMenuItem(
              key: const ValueKey('api-new-grpc-bidi'),
              icon: HtkIcon.bidi,
              label: 'Bidirectional streaming',
              enabled: controller.canBidiApi,
              onTap: controller.canBidiApi
                  ? () => _activateMenuItem(widget.onOpenGrpcBidi)
                  : null,
            ),
            const Padding(
              padding: EdgeInsets.symmetric(vertical: HtkSpace.x1),
              child: Hairline(),
            ),
            _NewMenuItem(
              key: const ValueKey('api-new-grpc-back'),
              icon: HtkIcon.chevronRight,
              iconRotateQuarterTurns: 2,
              label: 'Back',
              onTap: () => setState(() => _newMenuPage = _NewMenuPage.root),
            ),
          ]
        : <Widget>[
            _NewMenuItem(
              key: const ValueKey('api-new-http-request'),
              icon: HtkIcon.http,
              label: 'HTTP request',
              onTap: () => _activateMenuItem(widget.onNewHttpRequest),
            ),
            _NewMenuItem(
              key: const ValueKey('api-new-graphql-request'),
              icon: HtkIcon.graphql,
              label: 'GraphQL request',
              onTap: () => _activateMenuItem(widget.onNewGraphqlRequest),
            ),
            _NewMenuItem(
              key: const ValueKey('api-new-grpc-request'),
              icon: HtkIcon.grpc,
              label: 'gRPC request',
              trailing: HtkGlyph(
                HtkIcon.chevronRight,
                size: 10,
                color: c.textTertiary,
              ),
              onTap: () => setState(() => _newMenuPage = _NewMenuPage.grpc),
            ),
            const Padding(
              padding: EdgeInsets.symmetric(vertical: HtkSpace.x1),
              child: Hairline(),
            ),
            _NewMenuItem(
              key: const ValueKey('api-new-folder'),
              icon: HtkIcon.folder,
              label: 'Folder',
              onTap: () => _activateMenuItem(widget.onAddFolder),
            ),
            _NewMenuItem(
              key: const ValueKey('api-new-collection'),
              icon: HtkIcon.collection,
              label: 'Collection',
              onTap: () => _activateMenuItem(widget.onNewCollection),
            ),
          ];
    return Container(
      key: const ValueKey('api-new-menu-panel'),
      width: 208,
      padding: const EdgeInsets.all(HtkSpace.x1),
      decoration: BoxDecoration(
        color: c.overlay,
        border: Border.all(color: c.borderStrong),
        borderRadius: const BorderRadius.all(HtkRadius.panel),
        boxShadow: const [
          BoxShadow(
            color: Color(0x33000000),
            blurRadius: 12,
            offset: Offset(0, 4),
          ),
        ],
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: items,
      ),
    );
  }

  Widget _buildCollections(HtkPalette c) {
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    return Stack(
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(
                HtkSpace.x2,
                HtkSpace.x2,
                HtkSpace.x2,
                HtkSpace.x1,
              ),
              child: Wrap(
                spacing: HtkSpace.x1,
                runSpacing: HtkSpace.x1,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  TapRegion(
                    groupId: _newMenuGroup,
                    onTapOutside: _onNewMenuTapOutside,
                    child: HtkButton(
                      key: const ValueKey('api-new-menu'),
                      label: 'New',
                      icon: HtkIcon.plus,
                      tooltip: 'Create',
                      onPressed: _toggleNewMenu,
                    ),
                  ),
                  HtkButton(
                    key: const ValueKey('api-import-menu'),
                    label: 'Import',
                    icon: HtkIcon.folder,
                    onPressed: widget.onOpenImport,
                  ),
                  HtkButton(
                    key: const ValueKey('api-export-postman'),
                    label: 'Export',
                    onPressed: collection == null ? null : widget.onOpenExport,
                  ),
                  HtkButton(
                    key: const ValueKey('api-team-bundle'),
                    label: 'Team bundle',
                    icon: HtkIcon.certificate,
                    onPressed: widget.onOpenTeamBundle,
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
              child: Container(
                height: 28,
                padding: const EdgeInsets.symmetric(horizontal: 6),
                decoration: BoxDecoration(
                  color: c.canvas,
                  border: Border.all(color: c.hairline),
                  borderRadius: const BorderRadius.all(HtkRadius.control),
                ),
                child: Row(
                  children: [
                    HtkGlyph(HtkIcon.search, size: 12, color: c.textTertiary),
                    const SizedBox(width: 6),
                    Expanded(
                      child: HtkTextField(
                        key: const ValueKey('api-search'),
                        controller: _search,
                        placeholder: 'Search collections…',
                        padding: EdgeInsets.zero,
                        minHeight: 22,
                        onChanged: (_) => setState(() {}),
                      ),
                    ),
                    if (_search.text.isNotEmpty)
                      GestureDetector(
                        key: const ValueKey('api-search-clear'),
                        behavior: HitTestBehavior.opaque,
                        onTap: () {
                          _search.clear();
                          setState(() {});
                        },
                        child: Padding(
                          padding: const EdgeInsets.all(4),
                          child: HtkGlyph(
                            HtkIcon.close,
                            size: 11,
                            color: c.textSecondary,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: HtkSpace.x1),
            const Hairline(),
            Expanded(
              child:
                  controller.loadingCollections &&
                      controller.collections.isEmpty
                  ? Center(
                      child: Text(
                        'Loading collections…',
                        style: HtkType.body.copyWith(color: c.textSecondary),
                      ),
                    )
                  : controller.collections.isEmpty
                  ? _EmptyPane(
                      title: controller.connected
                          ? 'No collections yet'
                          : 'No collections loaded',
                      detail: controller.connected
                          ? 'Create a collection or import a Postman document.'
                          : 'Reconnect to load your saved collections.',
                      action: controller.connected
                          ? HtkButton(
                              key: const ValueKey('api-empty-new'),
                              label: 'New collection',
                              icon: HtkIcon.folder,
                              kind: HtkButtonKind.outline,
                              onPressed: widget.onNewCollection,
                            )
                          : null,
                    )
                  : ListView(
                      key: const ValueKey('api-collection-tree'),
                      padding: const EdgeInsets.symmetric(
                        vertical: HtkSpace.x1,
                      ),
                      children: [
                        for (final entry in controller.collections)
                          if (_collectionVisible(entry))
                            ..._buildCollectionRows(entry, c),
                        if (controller.collectionsError != null)
                          _InlineNotice(
                            key: const ValueKey('api-collections-error'),
                            color: c.danger,
                            text: controller.collectionsError!,
                          ),
                      ],
                    ),
            ),
          ],
        ),
        if (_newMenuOpen)
          Positioned(
            left: HtkSpace.x2,
            top: 40,
            child: TapRegion(
              groupId: _newMenuGroup,
              onTapOutside: _onNewMenuTapOutside,
              child: _buildNewMenu(c),
            ),
          ),
      ],
    );
  }

  bool _collectionVisible(ApiCollection collection) {
    final query = _search.text.trim().toLowerCase();
    if (query.isEmpty) return true;
    if (collection.name.toLowerCase().contains(query)) return true;
    return collection.items.any((item) => _itemVisible(item, query));
  }

  bool _itemVisible(ApiItem item, String query) {
    if (item.name.toLowerCase().contains(query)) return true;
    if (item is ApiRequest) {
      final method = item.spec.method.toLowerCase();
      final url = mergeUrlParams(item.spec.url, item.params).toLowerCase();
      if (method.contains(query) || url.contains(query)) return true;
    }
    if (item is ApiFolder) {
      return item.items.any((child) => _itemVisible(child, query));
    }
    return false;
  }

  List<Widget> _buildCollectionRows(ApiCollection collection, HtkPalette c) {
    final query = _search.text.trim().toLowerCase();
    final nameMatches =
        query.isEmpty || collection.name.toLowerCase().contains(query);
    final expanded = query.isNotEmpty && !nameMatches
        ? true
        : _expanded.contains(collection.id);
    final selected =
        widget.controller.selectedCollectionId == collection.id &&
        widget.controller.selectedRequestId == null &&
        widget.controller.selectedFolderId == null;
    return [
      _treeRow(
        key: ValueKey('api-collection-${collection.id}'),
        selected: selected,
        depth: 0,
        onTap: () {
          widget.controller.selectCollection(collection);
          _toggleExpanded(collection.id);
        },
        leading: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Transform.rotate(
              angle: expanded ? 1.5707963267948966 : 0,
              child: HtkGlyph(
                HtkIcon.chevronRight,
                size: 12,
                color: c.textTertiary,
              ),
            ),
            const SizedBox(width: 2),
            HtkGlyph(HtkIcon.folder, size: 14, color: c.textSecondary),
          ],
        ),
        label: collection.name,
        trailing: Text(
          '${collection.requests.length}',
          style: HtkType.numeric.copyWith(color: c.textTertiary),
        ),
        actions: selected ? _treeActions() : null,
      ),
      if (expanded)
        for (final item in collection.items)
          if (query.isEmpty || nameMatches || _itemVisible(item, query))
            ..._buildItemRows(collection, item, 1, c, query, nameMatches),
    ];
  }

  List<Widget> _buildItemRows(
    ApiCollection collection,
    ApiItem item,
    int depth,
    HtkPalette c,
    String query,
    bool nameMatches,
  ) {
    final controller = widget.controller;
    if (item is ApiFolder) {
      final expanded =
          query.isNotEmpty &&
              !nameMatches &&
              !item.name.toLowerCase().contains(query)
          ? true
          : _expanded.contains(item.id);
      final selected =
          controller.selectedFolderId == item.id &&
          controller.selectedRequestId == null;
      return [
        _treeRow(
          key: ValueKey('api-folder-${item.id}'),
          selected: selected,
          depth: depth,
          onTap: () {
            controller.selectFolder(item);
            _toggleExpanded(item.id);
          },
          leading: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Transform.rotate(
                angle: expanded ? 1.5707963267948966 : 0,
                child: HtkGlyph(
                  HtkIcon.chevronRight,
                  size: 12,
                  color: c.textTertiary,
                ),
              ),
              const SizedBox(width: 2),
              HtkGlyph(HtkIcon.folder, size: 14, color: c.textSecondary),
            ],
          ),
          label: item.name,
          trailing: Text(
            '${item.items.length}',
            style: HtkType.numeric.copyWith(color: c.textTertiary),
          ),
          actions: selected ? _treeActions() : null,
        ),
        if (expanded)
          for (final child in item.items)
            if (query.isEmpty ||
                nameMatches ||
                item.name.toLowerCase().contains(query) ||
                _itemVisible(child, query))
              ..._buildItemRows(
                collection,
                child,
                depth + 1,
                c,
                query,
                nameMatches,
              ),
      ];
    }
    final request = item as ApiRequest;
    final draft = controller.draftFor(request);
    final dirty = controller.isRequestDirty(draft);
    final selected = controller.selectedRequestId == request.id;
    return [
      _treeRow(
        key: ValueKey('api-request-${request.id}'),
        selected: selected,
        depth: depth,
        onTap: () => controller.selectRequest(request),
        leading: request.isGraphqlRequest
            ? SizedBox(
                width: 42,
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: Semantics(
                    label: 'GraphQL request',
                    child: Container(
                      key: ValueKey('api-request-graphql-${request.id}'),
                      height: 18,
                      padding: const EdgeInsets.symmetric(horizontal: 5),
                      decoration: BoxDecoration(
                        color: c.signal.withValues(alpha: 0.10),
                        borderRadius: const BorderRadius.all(HtkRadius.pill),
                        border: Border.all(
                          color: c.signal.withValues(alpha: 0.22),
                        ),
                      ),
                      child: HtkGlyph(
                        HtkIcon.graphql,
                        size: 11,
                        color: c.signal,
                      ),
                    ),
                  ),
                ),
              )
            : MethodPill(request.spec.method),
        label: request.name,
        trailing: dirty
            ? Container(
                key: ValueKey('api-unsaved-${request.id}'),
                width: 6,
                height: 6,
                decoration: BoxDecoration(
                  color: c.warn,
                  shape: BoxShape.circle,
                ),
              )
            : null,
        actions: selected ? _treeActions() : null,
      ),
    ];
  }

  Widget _treeRow({
    required Key key,
    required int depth,
    required VoidCallback onTap,
    required Widget leading,
    required String label,
    required bool selected,
    Widget? trailing,
    Widget? actions,
  }) {
    final c = HtkTheme.of(context).c;
    return GestureDetector(
      key: key,
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        height: HtkSize.row,
        padding: EdgeInsets.only(
          left: HtkSpace.x2 + depth * 12,
          right: HtkSpace.x2,
        ),
        color: selected ? c.signalDim : const Color(0x00000000),
        child: Row(
          children: [
            leading,
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: HtkType.bodyMedium.copyWith(
                  color: selected ? c.textPrimary : c.textSecondary,
                ),
              ),
            ),
            if (trailing != null) ...[
              const SizedBox(width: HtkSpace.x1),
              trailing,
            ],
            if (actions != null) ...[const SizedBox(width: 2), actions],
          ],
        ),
      ),
    );
  }

  Widget _treeActions() => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      _TreeIconButton(
        key: const ValueKey('api-rename'),
        icon: HtkIcon.edit,
        tooltip: 'Rename',
        onTap: widget.onRenameSelection,
      ),
      _TreeIconButton(
        key: const ValueKey('api-delete'),
        icon: HtkIcon.trash,
        tooltip: 'Delete',
        color: HtkTheme.of(context).c.danger,
        onTap: widget.onDeleteSelection,
      ),
    ],
  );

  Widget _buildHistory(HtkPalette c) {
    final controller = widget.controller;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(
            HtkSpace.x3,
            HtkSpace.x2,
            HtkSpace.x2,
            HtkSpace.x1,
          ),
          child: Row(
            children: [
              const Expanded(child: HtkLabel('Recent sends')),
              HtkButton(
                key: const ValueKey('api-clear-history'),
                label: 'Clear',
                onPressed: controller.history.isEmpty
                    ? null
                    : () => unawaited(controller.clearHistory()),
              ),
            ],
          ),
        ),
        const Hairline(),
        if (controller.historyError != null)
          _InlineNotice(
            key: const ValueKey('api-history-error'),
            color: c.danger,
            text: controller.historyError!,
          ),
        Expanded(
          child: controller.history.isEmpty
              ? const _EmptyPane(
                  title: 'No history yet',
                  detail: 'Sent requests appear here with status and timing.',
                )
              : ListView(
                  key: const ValueKey('api-history-list'),
                  children: [
                    for (final entry in controller.history)
                      _historyRow(entry, c),
                    if (controller.history.length < controller.historyTotal)
                      Padding(
                        padding: const EdgeInsets.all(HtkSpace.x2),
                        child: HtkButton(
                          key: const ValueKey('api-history-more'),
                          label: 'Load more',
                          onPressed: controller.historyLoading
                              ? null
                              : () => unawaited(
                                  controller.loadHistory(append: true),
                                ),
                        ),
                      ),
                  ],
                ),
        ),
      ],
    );
  }

  Widget _historyRow(ApiHistoryEntry entry, HtkPalette c) {
    final time = DateTime.fromMillisecondsSinceEpoch(entry.startedAtUnixMs)
        .toLocal();
    final stamp =
        '${time.hour.toString().padLeft(2, '0')}:'
        '${time.minute.toString().padLeft(2, '0')}:'
        '${time.second.toString().padLeft(2, '0')}';
    return GestureDetector(
      key: ValueKey('api-history-${entry.id}'),
      behavior: HitTestBehavior.opaque,
      onTap: () {
        widget.controller.reopenHistory(entry);
        setState(() => _sidebarTab = _SidebarTab.collections);
        widget.onHistoryReopened();
      },
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: HtkSpace.x3,
          vertical: HtkSpace.x1,
        ),
        decoration: BoxDecoration(
          border: Border(bottom: BorderSide(color: c.hairline)),
        ),
        child: Row(
          children: [
            MethodPill(entry.method),
            const SizedBox(width: HtkSpace.x1),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    widget.controller.redactSecret(entry.url),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                  Text(
                    '$stamp · ${entry.durationMs} ms',
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
            const SizedBox(width: HtkSpace.x1),
            entry.status == 0
                ? Text(
                    '—',
                    style: HtkType.numeric.copyWith(color: c.textTertiary),
                  )
                : StatusCode(entry.status),
          ],
        ),
      ),
    );
  }
}

class _InlineNotice extends StatelessWidget {
  const _InlineNotice({super.key, required this.color, required this.text});

  final Color color;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(
        horizontal: HtkSpace.x3,
        vertical: HtkSpace.x1,
      ),
      color: color.withValues(alpha: 0.10),
      child: HtkSelectableRegion(
        child: Text(
          text,
          style: HtkType.body.copyWith(color: color, fontSize: 12),
        ),
      ),
    );
  }
}

class _EmptyPane extends StatelessWidget {
  const _EmptyPane({
    super.key,
    required this.title,
    required this.detail,
    this.action,
  });

  final String title;
  final String detail;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return LayoutBuilder(
      builder: (context, constraints) => SingleChildScrollView(
        child: ConstrainedBox(
          constraints: BoxConstraints(minHeight: constraints.maxHeight),
          child: Center(
            child: Padding(
              padding: const EdgeInsets.all(HtkSpace.x5),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    title,
                    textAlign: TextAlign.center,
                    style: HtkType.title.copyWith(color: c.textPrimary),
                  ),
                  const SizedBox(height: HtkSpace.x1),
                  Text(
                    detail,
                    textAlign: TextAlign.center,
                    style: HtkType.body.copyWith(color: c.textSecondary),
                  ),
                  if (action != null) ...[
                    const SizedBox(height: HtkSpace.x3),
                    action!,
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CommentCard extends StatelessWidget {
  const _CommentCard({
    super.key,
    required this.comment,
    required this.onDelete,
  });

  final ApiComment comment;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final author = comment.author.trim().isEmpty
        ? 'Unknown'
        : comment.author.trim();
    return Container(
      margin: const EdgeInsets.only(bottom: HtkSpace.x1),
      padding: const EdgeInsets.all(HtkSpace.x2),
      decoration: BoxDecoration(
        color: c.surface,
        border: Border.all(color: c.hairline),
        borderRadius: const BorderRadius.all(HtkRadius.control),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  author,
                  style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                ),
              ),
              Text(
                _formatCommentTime(comment.createdAt),
                style: HtkType.numeric.copyWith(
                  color: c.textTertiary,
                  fontSize: 11,
                ),
              ),
              const SizedBox(width: HtkSpace.x1),
              GestureDetector(
                key: ValueKey('api-comment-delete-${comment.id}'),
                behavior: HitTestBehavior.opaque,
                onTap: onDelete,
                child: Padding(
                  padding: const EdgeInsets.all(HtkSpace.x1),
                  child: HtkGlyph(
                    HtkIcon.close,
                    size: 13,
                    color: c.textTertiary,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: HtkSpace.x1),
          HtkSelectableRegion(
            child: Text(
              comment.text,
              style: HtkType.body.copyWith(color: c.textSecondary),
            ),
          ),
        ],
      ),
    );
  }
}

String _formatCommentTime(DateTime time) {
  final local = time.toLocal();
  String two(int value) => value.toString().padLeft(2, '0');
  return '${local.year}-${two(local.month)}-${two(local.day)} '
      '${two(local.hour)}:${two(local.minute)}';
}

class _ResponseError extends StatelessWidget {
  const _ResponseError({super.key, required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return SingleChildScrollView(
      padding: const EdgeInsets.all(HtkSpace.x4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'Request failed',
            style: HtkType.title.copyWith(color: c.danger),
          ),
          const SizedBox(height: HtkSpace.x1),
          HtkSelectableRegion(
            child: Text(
              message,
              style: HtkType.dataStyle.copyWith(color: c.textSecondary),
            ),
          ),
        ],
      ),
    );
  }
}

/// Editable rows with enable/disable and add/remove.
class _KeyValueEditor extends StatefulWidget {
  const _KeyValueEditor({
    super.key,
    required this.prefix,
    required this.rows,
    required this.namePlaceholder,
    required this.valuePlaceholder,
    required this.onChanged,
    this.variables = const {},
  });

  final String prefix;
  final List<ApiKeyValue> rows;
  final String namePlaceholder;
  final String valuePlaceholder;
  final ValueChanged<List<ApiKeyValue>> onChanged;

  /// Display-only previews for `{{name}}` highlighting and hover.
  final Map<String, ApiVariablePreview> variables;

  @override
  State<_KeyValueEditor> createState() => _KeyValueEditorState();
}

class _KeyValueEditorState extends State<_KeyValueEditor> {
  final Map<String, _KeyValueControllers> _controllers = {};

  @override
  void initState() {
    super.initState();
    _syncControllers();
  }

  @override
  void didUpdateWidget(_KeyValueEditor oldWidget) {
    super.didUpdateWidget(oldWidget);
    _syncControllers();
  }

  void _syncControllers() {
    final ids = {for (final row in widget.rows) row.id};
    for (final id in _controllers.keys.toList()) {
      if (!ids.contains(id)) {
        _controllers.remove(id)?.dispose();
      }
    }
    for (final row in widget.rows) {
      final controllers = _controllers.putIfAbsent(
        row.id,
        () => _KeyValueControllers(row.key, row.value),
      );
      if (controllers.name.text != row.key) {
        controllers.name.text = row.key;
      }
      if (controllers.value.text != row.value) {
        controllers.value.text = row.value;
      }
      controllers.name.setVariables(widget.variables);
      controllers.value.setVariables(widget.variables);
    }
  }

  @override
  void dispose() {
    for (final controllers in _controllers.values) {
      controllers.dispose();
    }
    super.dispose();
  }

  void _update(int index, {bool? enabled, String? key, String? value}) {
    final rows = [
      for (final row in widget.rows)
        ApiKeyValue(
          id: row.id,
          key: row.key,
          value: row.value,
          enabled: row.enabled,
        ),
    ];
    final row = rows[index];
    if (enabled != null) row.enabled = enabled;
    if (key != null) row.key = key;
    if (value != null) row.value = value;
    widget.onChanged(rows);
  }

  void _add() {
    widget.onChanged([
      ...widget.rows,
      ApiKeyValue(key: '', value: '', enabled: true),
    ]);
  }

  void _remove(int index) {
    final rows = [
      for (var i = 0; i < widget.rows.length; i++)
        if (i != index)
          ApiKeyValue(
            id: widget.rows[i].id,
            key: widget.rows[i].key,
            value: widget.rows[i].value,
            enabled: widget.rows[i].enabled,
          ),
    ];
    _controllers.remove(widget.rows[index].id)?.dispose();
    widget.onChanged(rows);
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(
          child: ListView(
            padding: const EdgeInsets.symmetric(
              horizontal: HtkSpace.x3,
              vertical: HtkSpace.x1,
            ),
            children: [
              for (var index = 0; index < widget.rows.length; index++)
                _row(context, c, index),
              if (widget.rows.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: HtkSpace.x3),
                  child: Text(
                    'No rows yet.',
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ),
            ],
          ),
        ),
        const Hairline(),
        Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: HtkSpace.x3,
            vertical: HtkSpace.x1,
          ),
          child: Align(
            alignment: Alignment.centerLeft,
            child: HtkButton(
              key: ValueKey('api-${widget.prefix}-add'),
              label: 'Add row',
              onPressed: _add,
            ),
          ),
        ),
      ],
    );
  }

  Widget _row(BuildContext context, HtkPalette c, int index) {
    final row = widget.rows[index];
    final controllers = _controllers[row.id]!;
    return Container(
      height: 36,
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: Row(
        children: [
          HtkToggle(
            key: ValueKey('api-${widget.prefix}-toggle-${row.id}'),
            value: row.enabled,
            semanticLabel: row.enabled ? 'Disable row' : 'Enable row',
            onChanged: (value) => _update(index, enabled: value),
          ),
          SizedBox(
            width: 170,
            child: ApiVariableHover(
              controller: controllers.name,
              variables: widget.variables,
              onChanged: (value) => _update(index, key: value),
              child: HtkTextField(
                key: ValueKey('api-${widget.prefix}-name-${row.id}'),
                controller: controllers.name,
                placeholder: widget.namePlaceholder,
                onChanged: (value) => _update(index, key: value),
              ),
            ),
          ),
          const SizedBox(width: HtkSpace.x1),
          Expanded(
            child: ApiVariableHover(
              controller: controllers.value,
              variables: widget.variables,
              onChanged: (value) => _update(index, value: value),
              child: HtkTextField(
                key: ValueKey('api-${widget.prefix}-value-${row.id}'),
                controller: controllers.value,
                placeholder: widget.valuePlaceholder,
                onChanged: (value) => _update(index, value: value),
              ),
            ),
          ),
          const SizedBox(width: HtkSpace.x1),
          GestureDetector(
            key: ValueKey('api-${widget.prefix}-remove-${row.id}'),
            behavior: HitTestBehavior.opaque,
            onTap: () => _remove(index),
            child: Padding(
              padding: const EdgeInsets.all(HtkSpace.x1),
              child: HtkGlyph(HtkIcon.close, size: 13, color: c.textTertiary),
            ),
          ),
        ],
      ),
    );
  }
}

class _KeyValueControllers {
  _KeyValueControllers(String key, String value)
    : name = VariableTextEditingController(text: key),
      value = VariableTextEditingController(text: value);

  final VariableTextEditingController name;
  final VariableTextEditingController value;

  void dispose() {
    name.dispose();
    value.dispose();
  }
}

class _MultipartEditor extends StatefulWidget {
  const _MultipartEditor({
    super.key,
    required this.fields,
    required this.onChanged,
  });

  final List<ApiMultipartField> fields;
  final ValueChanged<List<ApiMultipartField>> onChanged;

  @override
  State<_MultipartEditor> createState() => _MultipartEditorState();
}

class _MultipartEditorState extends State<_MultipartEditor> {
  final Map<String, _MultipartControllers> _controllers = {};

  @override
  void initState() {
    super.initState();
    _syncControllers();
  }

  @override
  void didUpdateWidget(_MultipartEditor oldWidget) {
    super.didUpdateWidget(oldWidget);
    _syncControllers();
  }

  void _syncControllers() {
    final ids = {for (final field in widget.fields) field.id};
    for (final id in _controllers.keys.toList()) {
      if (!ids.contains(id)) _controllers.remove(id)?.dispose();
    }
    for (final field in widget.fields) {
      final controllers = _controllers.putIfAbsent(
        field.id,
        () => _MultipartControllers(field),
      );
      controllers.sync(field);
    }
  }

  @override
  void dispose() {
    for (final controllers in _controllers.values) {
      controllers.dispose();
    }
    super.dispose();
  }

  List<ApiMultipartField> _copy() => [
    for (final field in widget.fields) field.copy(),
  ];

  void _update(int index, void Function(ApiMultipartField field) change) {
    final fields = _copy();
    change(fields[index]);
    widget.onChanged(fields);
  }

  void _move(int index, int delta) {
    final target = index + delta;
    if (target < 0 || target >= widget.fields.length) return;
    final fields = _copy();
    final field = fields.removeAt(index);
    fields.insert(target, field);
    widget.onChanged(fields);
  }

  void _add({required bool file}) {
    final fields = _copy()
      ..add(ApiMultipartField(name: '', isFile: file, value: '', path: ''));
    widget.onChanged(fields);
  }

  void _remove(int index) {
    final fields = _copy()..removeAt(index);
    _controllers.remove(widget.fields[index].id)?.dispose();
    widget.onChanged(fields);
  }

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(
          child: ListView(
            key: const ValueKey('api-multipart-list'),
            padding: const EdgeInsets.symmetric(
              horizontal: HtkSpace.x3,
              vertical: HtkSpace.x1,
            ),
            children: [
              for (var index = 0; index < widget.fields.length; index++)
                _row(c, index),
              if (widget.fields.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: HtkSpace.x3),
                  child: Text(
                    'No fields yet. Add text or file rows.',
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ),
            ],
          ),
        ),
        const Hairline(),
        Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: HtkSpace.x3,
            vertical: HtkSpace.x1,
          ),
          child: Row(
            children: [
              HtkButton(
                key: const ValueKey('api-multipart-add-text'),
                label: 'Add text',
                onPressed: () => _add(file: false),
              ),
              const SizedBox(width: 4),
              HtkButton(
                key: const ValueKey('api-multipart-add-file'),
                label: 'Add file',
                onPressed: () => _add(file: true),
              ),
              const Spacer(),
              Text(
                'multipart/form-data',
                style: HtkType.pill.copyWith(color: c.textTertiary),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _row(HtkPalette c, int index) {
    final field = widget.fields[index];
    final controllers = _controllers[field.id]!;
    final missing =
        field.isFile &&
        field.enabled &&
        field.name.isNotEmpty &&
        field.path.trim().isNotEmpty &&
        !field.path.trim().startsWith('~') &&
        !File(field.path.trim()).existsSync();
    return Container(
      key: ValueKey('api-multipart-field-${field.id}'),
      padding: const EdgeInsets.symmetric(vertical: 4),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.hairline)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              HtkToggle(
                key: ValueKey('api-multipart-enabled-${field.id}'),
                value: field.enabled,
                semanticLabel: field.enabled ? 'Disable row' : 'Enable row',
                onChanged: (value) =>
                    _update(index, (field) => field.enabled = value),
              ),
              const SizedBox(width: 4),
              GestureDetector(
                key: ValueKey('api-multipart-type-${field.id}'),
                behavior: HitTestBehavior.opaque,
                onTap: () => _update(index, (field) {
                  field.isFile = !field.isFile;
                  if (field.isFile) field.value = '';
                }),
                child: Container(
                  width: 46,
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  decoration: BoxDecoration(
                    color: field.isFile
                        ? c.info.withValues(alpha: 0.12)
                        : const Color(0x00000000),
                    border: Border.all(
                      color: field.isFile ? c.info : c.hairline,
                    ),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  child: Text(
                    field.isFile ? 'file' : 'text',
                    textAlign: TextAlign.center,
                    style: HtkType.pill.copyWith(
                      color: field.isFile ? c.info : c.textTertiary,
                      fontSize: 9,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 4),
              SizedBox(
                width: 150,
                child: HtkTextField(
                  key: ValueKey('api-multipart-name-${field.id}'),
                  controller: controllers.name,
                  placeholder: 'field name',
                  onChanged: (value) =>
                      _update(index, (field) => field.name = value),
                ),
              ),
              const SizedBox(width: 4),
              Expanded(
                child: HtkTextField(
                  key: ValueKey('api-multipart-value-${field.id}'),
                  controller: field.isFile
                      ? controllers.path
                      : controllers.value,
                  placeholder: field.isFile ? '/tmp/a.txt' : 'value',
                  onChanged: (value) => _update(
                    index,
                    (field) =>
                        field.isFile ? field.path = value : field.value = value,
                  ),
                ),
              ),
              const SizedBox(width: 2),
              _iconButton(
                key: ValueKey('api-multipart-up-${field.id}'),
                icon: HtkIcon.chevronRight,
                rotate: -1.5707963267948966,
                color: index == 0 ? c.textTertiary : c.textSecondary,
                onTap: index == 0 ? null : () => _move(index, -1),
              ),
              _iconButton(
                key: ValueKey('api-multipart-down-${field.id}'),
                icon: HtkIcon.chevronRight,
                rotate: 1.5707963267948966,
                color: index == widget.fields.length - 1
                    ? c.textTertiary
                    : c.textSecondary,
                onTap: index == widget.fields.length - 1
                    ? null
                    : () => _move(index, 1),
              ),
              GestureDetector(
                key: ValueKey('api-multipart-remove-${field.id}'),
                behavior: HitTestBehavior.opaque,
                onTap: () => _remove(index),
                child: Padding(
                  padding: const EdgeInsets.all(HtkSpace.x1),
                  child: HtkGlyph(
                    HtkIcon.close,
                    size: 12,
                    color: c.textTertiary,
                  ),
                ),
              ),
            ],
          ),
          if (field.isFile)
            Padding(
              padding: const EdgeInsets.only(left: 52, top: 3),
              child: Row(
                children: [
                  SizedBox(
                    width: 150,
                    child: HtkTextField(
                      key: ValueKey('api-multipart-filename-${field.id}'),
                      controller: controllers.filename,
                      placeholder: 'filename override',
                      onChanged: (value) =>
                          _update(index, (field) => field.filename = value),
                    ),
                  ),
                  const SizedBox(width: 4),
                  SizedBox(
                    width: 170,
                    child: HtkTextField(
                      key: ValueKey('api-multipart-content-type-${field.id}'),
                      controller: controllers.contentType,
                      placeholder: 'content type',
                      onChanged: (value) =>
                          _update(index, (field) => field.contentType = value),
                    ),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                  if (missing)
                    Text(
                      'File not found',
                      key: ValueKey('api-multipart-missing-${field.id}'),
                      style: HtkType.body.copyWith(
                        color: c.danger,
                        fontSize: 11,
                      ),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _iconButton({
    required Key key,
    required HtkIcon icon,
    required double rotate,
    required Color color,
    required VoidCallback? onTap,
  }) {
    return GestureDetector(
      key: key,
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.all(3),
        child: Transform.rotate(
          angle: rotate,
          child: HtkGlyph(icon, size: 11, color: color),
        ),
      ),
    );
  }
}

class _MultipartControllers {
  _MultipartControllers(ApiMultipartField field)
    : name = TextEditingController(text: field.name),
      value = TextEditingController(text: field.value),
      path = TextEditingController(text: field.path),
      filename = TextEditingController(text: field.filename),
      contentType = TextEditingController(text: field.contentType);

  final TextEditingController name;
  final TextEditingController value;
  final TextEditingController path;
  final TextEditingController filename;
  final TextEditingController contentType;

  void sync(ApiMultipartField field) {
    if (name.text != field.name) name.text = field.name;
    if (value.text != field.value) value.text = field.value;
    if (path.text != field.path) path.text = field.path;
    if (filename.text != field.filename) filename.text = field.filename;
    if (contentType.text != field.contentType) {
      contentType.text = field.contentType;
    }
  }

  void dispose() {
    name.dispose();
    value.dispose();
    path.dispose();
    filename.dispose();
    contentType.dispose();
  }
}

class _HeaderTable extends StatelessWidget {
  const _HeaderTable({super.key, required this.headers});

  final List<ApiKeyValue> headers;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return HtkSelectableRegion(
      child: ListView(
        padding: const EdgeInsets.all(HtkSpace.x3),
        children: [
          for (final header in headers)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 3),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 180,
                    child: Text(
                      header.key,
                      style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                    ),
                  ),
                  const SizedBox(width: HtkSpace.x2),
                  Expanded(
                    child: Text(
                      header.value,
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

/// Compact 22 px icon action used in the API collection tree.
class _TreeIconButton extends StatefulWidget {
  const _TreeIconButton({
    super.key,
    required this.icon,
    required this.tooltip,
    required this.onTap,
    this.color,
  });

  final HtkIcon icon;
  final String tooltip;
  final VoidCallback onTap;
  final Color? color;

  @override
  State<_TreeIconButton> createState() => _TreeIconButtonState();
}

class _TreeIconButtonState extends State<_TreeIconButton> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return Semantics(
      button: true,
      label: widget.tooltip,
      child: HtkTooltip(
        message: widget.tooltip,
        child: MouseRegion(
          cursor: SystemMouseCursors.click,
          onEnter: (_) => setState(() => _hovered = true),
          onExit: (_) => setState(() => _hovered = false),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: widget.onTap,
            child: Container(
              width: 22,
              height: 22,
              decoration: BoxDecoration(
                color: _hovered ? c.raised : const Color(0x00000000),
                borderRadius: const BorderRadius.all(HtkRadius.control),
              ),
              child: Center(
                child: HtkGlyph(
                  widget.icon,
                  size: 13,
                  color: widget.color ?? c.textSecondary,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
