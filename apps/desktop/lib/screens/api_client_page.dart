/// API testing client: collections, request builder, response and history.
///
/// The page is a view over [ApiWorkspaceController]; the shell owns the
/// controller so drafts survive rail switches. Design primitives only, no
/// Material widgets and no new packages.
library;

import 'dart:async';
import 'dart:io';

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
import '../src/api/import_detect.dart';
import '../src/api/insomnia_import.dart';
import '../src/body/body_content.dart';
import '../src/editor/monaco_pane.dart';
import '../src/editor/monaco_variables.dart';
import '../src/graphql/response_validation.dart';
import '../src/graphql/schema.dart';
import '../src/plugins/plugin.dart';
import '../src/plugins/plugin_hook.dart';
import '../src/plugins/plugin_runner_factory.dart';
import '../src/plugins/plugin_store.dart';
import '../src/plugins/plugin_transform.dart';
import 'api_environment_panel.dart';
import 'api_runner_view.dart';
import 'graphql_response_summary.dart';
import 'grpc_bidi_dialog.dart';
import 'grpc_stream_dialog.dart';
import 'openapi_import_page.dart';
import 'api_tests_view.dart';
import 'body_inspector_view.dart';
import 'team_bundle_dialog.dart';

enum _SidebarTab { collections, history, runner }

enum _BuilderTab { params, headers, body, auth, tests, comments, settings }

enum _ResponseTab { body, headers, trailers }

class ApiClientPage extends StatefulWidget {
  const ApiClientPage({
    super.key,
    required this.controller,
    this.monacoEnabled = true,
    this.pluginStore,
    this.pluginHookRunner,
    this.pluginTransformTimeout = pluginHookDefaultTimeout,
  });

  final ApiWorkspaceController controller;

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
  final TextEditingController _search = TextEditingController();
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

  _SidebarTab _sidebarTab = _SidebarTab.collections;
  _BuilderTab _builderTab = _BuilderTab.params;
  _ResponseTab _responseTab = _ResponseTab.body;

  final Set<String> _expanded = {};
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
  bool _openApiOpen = false;
  bool _httpImportOpen = false;
  bool _insomniaImportOpen = false;
  bool _importMenuOpen = false;
  bool _autoImportOpen = false;
  bool _autoImportBusy = false;
  String? _autoImportError;
  bool _importBusy = false;
  bool _httpImportBusy = false;
  bool _insomniaImportBusy = false;
  String? _importError;
  String? _httpImportError;
  String? _insomniaImportError;
  final TextEditingController _importSource = TextEditingController();
  final TextEditingController _importName = TextEditingController();
  final TextEditingController _httpImportSource = TextEditingController();
  final TextEditingController _httpImportName = TextEditingController();
  final TextEditingController _insomniaImportSource = TextEditingController();
  final TextEditingController _insomniaImportName = TextEditingController();
  final TextEditingController _autoImportSource = TextEditingController();
  final TextEditingController _autoImportName = TextEditingController();
  String _openApiInitialSource = '';
  String _openApiInitialName = '';

  bool _environmentPanelOpen = false;
  bool _graphqlMonacoReady = false;
  GraphqlSchema? _graphqlSchema;
  String? _graphqlSchemaError;
  bool _graphqlSchemaBusy = false;
  bool _grpcStreamOpen = false;
  bool _grpcBidiOpen = false;

  // Response validation is synchronous but can decode a large body, so keep
  // the last result until the response, schema or query text changes.
  ApiResponseView? _graphqlValidatedResponse;
  GraphqlSchema? _graphqlValidatedSchema;
  String? _graphqlValidatedQuery;
  GraphqlResponseValidation? _graphqlValidation;

  bool _exportOpen = false;
  bool _exportBusy = false;
  String? _exportStatus;
  String? _exportError;
  bool _teamBundleOpen = false;

  PluginStore? _ownedPluginStore;
  PluginHookRunner? _ownedPluginRunner;
  Future<void>? _pluginsLoad;
  List<Plugin> _plugins = const [];
  bool _pluginsLoading = true;
  String? _pluginsError;
  String? _pluginTransformStatus;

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
      unawaited(widget.controller.ensureLoaded());
      _syncFromDraft();
    }
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onWorkspaceChanged);
    _search.dispose();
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
    _importSource.dispose();
    _importName.dispose();
    _httpImportSource.dispose();
    _httpImportName.dispose();
    _insomniaImportSource.dispose();
    _insomniaImportName.dispose();
    _autoImportSource.dispose();
    _autoImportName.dispose();
    final runner = _ownedPluginRunner;
    if (runner != null) unawaited(runner.dispose());
    super.dispose();
  }

  void _onWorkspaceChanged() {
    if (!mounted) return;
    _syncFromDraft();
    setState(() {});
  }

  void _syncFromDraft() {
    final draft = widget.controller.selectedDraft;
    if (draft == null) {
      _controlledRequestId = null;
      return;
    }
    if (draft.id != _controlledRequestId) {
      _controlledRequestId = draft.id;
      _methodMenuOpen = false;
      _monacoReady = false;
      _graphqlMonacoReady = false;
      _graphqlSchema = null;
      _graphqlSchemaError = null;
      _graphqlSchemaBusy = false;
      _monacoKeySuffix = null;
      _pluginTransformStatus = null;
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
    }
    if (widget.controller.collections.isNotEmpty &&
        _expanded.isEmpty &&
        widget.controller.selectedCollection != null) {
      _expanded.add(widget.controller.selectedCollection!.id);
    }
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

  /// Recompute previews and push them into the shared builder controllers.
  ///
  /// Called from [_buildBuilder] so every editable field renders the current
  /// colours; this never touches draft text or send-time resolution.
  Map<String, ApiVariablePreview> _syncVariablePreviews() {
    final variables = widget.controller.previewVariables();
    _variables = variables;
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

  Map<String, MonacoVariable> _monacoVariables() => {
    for (final entry in _variables.entries)
      entry.key: MonacoVariable(
        name: entry.value.name,
        value: entry.value.displayValue,
        scope: entry.value.scopeLabel,
        secret: entry.value.secret,
        undefined: !entry.value.defined,
      ),
  };

  Future<void> _flushBody() async {
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    if (_usesMonaco(draft) && _monacoReady) {
      final text = await _monaco.getValue();
      if (text != draft.spec.body.text) {
        draft.spec.body.text = text;
        widget.controller.updateDraft(draft);
      }
    }
    if (draft.spec.body.mode == ApiBodyMode.graphql &&
        widget.monacoEnabled &&
        _graphqlMonacoReady) {
      final variables = await _graphqlMonaco.getValue();
      if (variables != draft.spec.body.graphqlVariables) {
        draft.spec.body.graphqlVariables = variables;
        widget.controller.updateDraft(draft);
      }
    }
  }

  bool _usesMonaco(ApiRequest draft) =>
      widget.monacoEnabled &&
      (draft.spec.body.mode == ApiBodyMode.raw ||
          draft.spec.body.mode == ApiBodyMode.json ||
          draft.spec.body.mode == ApiBodyMode.graphql);

  void _onUrlChanged(String value) {
    _mutate((draft) => draft.spec.url = value);
  }

  void _onUrlSubmitted(String value) {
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
    setState(() => _builderTab = _BuilderTab.params);
  }

  void _setBodyMode(ApiBodyMode mode) {
    final draft = widget.controller.selectedDraft;
    if (draft == null) return;
    unawaited(_flushBody());
    _mutate((draft) => draft.spec.body.mode = mode);
    _bodyText.text = draft.spec.body.text;
    _graphqlVariables.text = draft.spec.body.graphqlVariables;
    _persistedQueryId.text = draft.spec.body.persistedQueryId;
    _monacoReady = false;
    _graphqlMonacoReady = false;
    _monacoKeySuffix = mode.name;
    setState(() {});
  }

  void _onBodyTextChanged(String value) {
    _mutate((draft) {
      draft.spec.body.mode = draft.spec.body.mode == ApiBodyMode.none
          ? ApiBodyMode.raw
          : draft.spec.body.mode;
      draft.spec.body.text = value;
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
    final requestIds = List<String>.of(draft.requestPluginIds);
    final responseIds = List<String>.of(draft.responsePluginIds);
    if (requestIds.isNotEmpty || responseIds.isNotEmpty) {
      await _ensurePluginsLoaded();
    }
    await _flushBody();
    if (!mounted) return;
    setState(() {
      _pluginTransformStatus = requestIds.isEmpty
          ? null
          : 'Running ${requestIds.length} request transform(s)…';
    });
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
                  setState(() {
                    _pluginTransformStatus =
                        'Request transform applied: '
                        '${plugins.map((plugin) => plugin.name).join(', ')}.';
                  });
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
                  setState(() {
                    _pluginTransformStatus =
                        'Response transform applied: '
                        '${plugins.map((plugin) => plugin.name).join(', ')}.';
                  });
                }
                return transformed;
              },
      );
    } finally {
      if (mounted && widget.controller.sendError != null) {
        setState(() => _pluginTransformStatus = null);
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

  Future<void> _addRequest() async {
    final request = await widget.controller.addRequest(name: 'New request');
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

  Future<void> _runImport() async {
    setState(() {
      _importBusy = true;
      _importError = null;
    });
    try {
      await widget.controller.importPostman(
        _importSource.text,
        name: _importName.text,
      );
      if (!mounted) return;
      setState(() {
        _importBusy = false;
        _importOpen = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _importBusy = false;
        _importError = _describe(error);
      });
    }
  }

  Future<void> _runHttpImport() async {
    setState(() {
      _httpImportBusy = true;
      _httpImportError = null;
    });
    try {
      await widget.controller.importHttpRequests(
        _httpImportSource.text,
        name: _httpImportName.text,
      );
      if (!mounted) return;
      setState(() {
        _httpImportBusy = false;
        _httpImportOpen = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _httpImportBusy = false;
        _httpImportError = _describe(error);
      });
    }
  }

  Future<void> _runInsomniaImport() async {
    setState(() {
      _insomniaImportBusy = true;
      _insomniaImportError = null;
    });
    try {
      await widget.controller.importInsomnia(
        _insomniaImportSource.text,
        name: _insomniaImportName.text,
      );
      if (!mounted) return;
      setState(() {
        _insomniaImportBusy = false;
        _insomniaImportOpen = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _insomniaImportBusy = false;
        _insomniaImportError = _describe(error);
      });
    }
  }

  Future<void> _runExport() async {
    final collection = widget.controller.selectedCollection;
    if (collection == null) return;
    setState(() {
      _exportBusy = true;
      _exportError = null;
      _exportStatus = null;
    });
    try {
      final path = await widget.controller.exportPostman(collection);
      if (!mounted) return;
      final warnings = widget.controller.lastExportWarnings;
      setState(() {
        _exportBusy = false;
        _exportOpen = false;
        _exportStatus = warnings.isEmpty
            ? 'Exported to $path'
            : 'Exported to $path — ${warnings.join(' ')}';
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _exportBusy = false;
        _exportError = _describe(error);
      });
    }
  }

  static String _describe(Object error) {
    final text = error.toString();
    return text.startsWith('Exception: ') ? text.substring(11) : text;
  }

  void _toggleExpanded(String id) {
    setState(() {
      if (!_expanded.add(id)) _expanded.remove(id);
    });
  }

  // -------------------------------------------------------------------------
  // Build
  // -------------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    final draft = widget.controller.selectedDraft;
    final needsPluginSandbox =
        draft != null &&
        (draft.requestPluginIds.isNotEmpty ||
            draft.responsePluginIds.isNotEmpty);
    final pluginHost = needsPluginSandbox
        ? _pluginRunner.buildHost(context)
        : null;
    return ColoredBox(
      color: c.canvas,
      child: Stack(
        children: [
          LayoutBuilder(
            builder: (context, constraints) {
              final sidebarWidth = constraints.maxWidth >= 1100 ? 248.0 : 220.0;
              final sidebar = SizedBox(
                width: sidebarWidth,
                child: _buildSidebar(c),
              );
              if (constraints.maxWidth >= 1100) {
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    sidebar,
                    const Hairline(axis: Axis.vertical),
                    Expanded(flex: 6, child: _buildBuilder(c)),
                    const Hairline(axis: Axis.vertical),
                    Expanded(flex: 5, child: _buildResponse(c)),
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
                        Expanded(child: _buildBuilder(c)),
                      ],
                    ),
                  ),
                  const Hairline(),
                  Expanded(child: _buildResponse(c)),
                ],
              );
            },
          ),
          if (_grpcStreamOpen && widget.controller.client != null)
            Positioned.fill(
              child: GrpcStreamDialog(
                send: widget.controller.streamApiRequest,
                initialUrl: _url.text,
                onClose: () => setState(() => _grpcStreamOpen = false),
              ),
            ),
          if (_grpcBidiOpen && widget.controller.client != null)
            Positioned.fill(
              child: GrpcBidiDialog(
                bidiSend: widget.controller.bidiApiRequest,
                initialUrl: _url.text,
                onClose: () => setState(() => _grpcBidiOpen = false),
              ),
            ),
          if (_importOpen) _buildImportOverlay(c),
          if (_httpImportOpen) _buildHttpImportOverlay(c),
          if (_insomniaImportOpen) _buildInsomniaImportOverlay(c),
          if (_autoImportOpen) _buildAutoImportOverlay(c),
          if (_openApiOpen)
            Positioned.fill(
              child: OpenApiImportPage(
                key: const ValueKey('api-openapi-page'),
                initialSource: _openApiInitialSource,
                initialName: _openApiInitialName,
                onImport: (source, name) => importOpenApiSource(
                  source,
                  name: name.trim().isEmpty ? null : name.trim(),
                ),
                onImported: (collection) {
                  unawaited(() async {
                    await widget.controller.saveImportedCollection(collection);
                    if (!mounted) return;
                    setState(() => _openApiOpen = false);
                  }());
                },
                onClose: () => setState(() => _openApiOpen = false),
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
          if (pluginHost != null)
            Positioned(
              left: 0,
              bottom: 0,
              child: SizedBox(width: 1, height: 1, child: pluginHost),
            ),
          if (_promptTitle != null) _buildPromptOverlay(c),
          if (_deleteAction != null) _buildDeleteDialog(c),
        ],
      ),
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
  // Sidebar
  // -------------------------------------------------------------------------

  Widget _buildSidebar(HtkPalette c) {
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
              onTap: () => setState(() => _environmentPanelOpen = true),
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
                    onTap: () =>
                        setState(() => _sidebarTab = _SidebarTab.collections),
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
                      setState(() => _sidebarTab = _SidebarTab.history);
                      unawaited(controller.loadHistory());
                    },
                  ),
                  const SizedBox(width: HtkSpace.x4),
                  HtkTab(
                    key: const ValueKey('api-sidebar-runner'),
                    label: 'Runner',
                    selected: _sidebarTab == _SidebarTab.runner,
                    onTap: () =>
                        setState(() => _sidebarTab = _SidebarTab.runner),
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
          if (_exportStatus != null)
            _InlineNotice(
              key: const ValueKey('api-export-status'),
              color: c.signal,
              text: _exportStatus!,
            ),
          if (_exportError != null)
            _InlineNotice(
              key: const ValueKey('api-export-error'),
              color: c.danger,
              text: _exportError!,
            ),
        ],
      ),
    );
  }

  Widget _buildCollections(HtkPalette c) {
    final controller = widget.controller;
    final collection = controller.selectedCollection;
    return Column(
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
              HtkButton(
                key: const ValueKey('api-new-collection'),
                label: 'New',
                icon: HtkIcon.folder,
                onPressed: _newCollection,
              ),
              HtkButton(
                key: const ValueKey('api-import-menu'),
                label: 'Import',
                icon: HtkIcon.folder,
                onPressed: () =>
                    setState(() => _importMenuOpen = !_importMenuOpen),
              ),
              HtkButton(
                key: const ValueKey('api-export-postman'),
                label: 'Export',
                onPressed: collection == null
                    ? null
                    : () => setState(() {
                        _exportOpen = true;
                        _exportError = null;
                        _exportStatus = null;
                      }),
              ),
              HtkButton(
                key: const ValueKey('api-team-bundle'),
                label: 'Team bundle',
                icon: HtkIcon.certificate,
                onPressed: () => setState(() => _teamBundleOpen = true),
              ),
            ],
          ),
        ),
        if (_importMenuOpen) _buildImportMenu(c),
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
        if (collection != null)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
            child: Wrap(
              spacing: 4,
              runSpacing: 2,
              children: [
                HtkButton(
                  key: const ValueKey('api-add-request'),
                  label: 'Request',
                  icon: HtkIcon.send,
                  onPressed: () => unawaited(_addRequest()),
                ),
                HtkButton(
                  key: const ValueKey('api-add-folder'),
                  label: 'Folder',
                  icon: HtkIcon.folder,
                  onPressed: () => unawaited(_addFolder()),
                ),
              ],
            ),
          ),
        const SizedBox(height: HtkSpace.x1),
        const Hairline(),
        Expanded(
          child: controller.loadingCollections && controller.collections.isEmpty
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
                          onPressed: _newCollection,
                        )
                      : null,
                )
              : ListView(
                  key: const ValueKey('api-collection-tree'),
                  padding: const EdgeInsets.symmetric(vertical: HtkSpace.x1),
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
        leading: MethodPill(request.spec.method),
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
        onTap: _renameSelection,
      ),
      _TreeIconButton(
        key: const ValueKey('api-delete'),
        icon: HtkIcon.trash,
        tooltip: 'Delete',
        color: HtkTheme.of(context).c.danger,
        onTap: _deleteSelection,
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
        _controlledRequestId = null;
        setState(() {
          _sidebarTab = _SidebarTab.collections;
          _builderTab = _BuilderTab.params;
        });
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
              : () => unawaited(_addRequest()),
        ),
      );
    }
    final collection = widget.controller.selectedCollection;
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
                        child: Row(
                          children: [
                            Text(
                              (collection?.name ?? '').toUpperCase(),
                              style: HtkType.pill.copyWith(
                                color: c.textTertiary,
                              ),
                            ),
                            const SizedBox(width: HtkSpace.x2),
                            Expanded(
                              child: ApiVariableHover(
                                controller: _url,
                                variables: variables,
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
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(width: HtkSpace.x1),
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
                if (_methodMenuOpen)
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
                  HtkTab(
                    key: const ValueKey('api-tab-params'),
                    label: 'Params',
                    count: draft.params.length,
                    selected: _builderTab == _BuilderTab.params,
                    onTap: () =>
                        setState(() => _builderTab = _BuilderTab.params),
                  ),
                  const SizedBox(width: HtkSpace.x3),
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
                    label: 'Body',
                    selected: _builderTab == _BuilderTab.body,
                    onTap: () => setState(() => _builderTab = _BuilderTab.body),
                  ),
                  const SizedBox(width: HtkSpace.x3),
                  HtkTab(
                    key: const ValueKey('api-tab-auth'),
                    label: 'Auth',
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
                        ? () => setState(() => _grpcStreamOpen = true)
                        : null,
                  ),
                  const SizedBox(width: HtkSpace.x1),
                  HtkButton(
                    key: const ValueKey('api-grpc-bidi'),
                    label: 'gRPC bidi',
                    icon: HtkIcon.send,
                    onPressed: widget.controller.canBidiApi
                        ? () => setState(() => _grpcBidiOpen = true)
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
        return _buildBodyTab(draft, c);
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
              detail: 'Choose Raw, JSON, Base64, Multipart or GraphQL.',
            ),
            ApiBodyMode.multipart => _MultipartEditor(
              key: ValueKey('api-multipart-${draft.id}'),
              fields: body.multipart,
              onChanged: (fields) =>
                  _mutate((draft) => draft.spec.body.multipart = fields),
            ),
            ApiBodyMode.graphql => _buildGraphqlBody(draft, c),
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

  Future<void> _fetchGraphqlSchema(ApiRequest draft) async {
    final collection = widget.controller.selectedCollection;
    if (collection == null || _graphqlSchemaBusy) return;
    setState(() {
      _graphqlSchemaBusy = true;
      _graphqlSchemaError = null;
    });
    try {
      final schema = await widget.controller.fetchGraphqlSchema(
        draft,
        collection,
      );
      if (!mounted) return;
      setState(() => _graphqlSchema = schema);
    } catch (error) {
      if (!mounted) return;
      setState(() => _graphqlSchemaError = _describe(error));
    } finally {
      if (mounted) setState(() => _graphqlSchemaBusy = false);
    }
  }

  Widget _buildGraphqlBody(ApiRequest draft, HtkPalette c) {
    final body = draft.spec.body;
    return ListView(
      padding: const EdgeInsets.all(HtkSpace.x3),
      children: [
        Row(
          children: [
            const HtkLabel('Query'),
            const Spacer(),
            if (_graphqlSchema != null)
              Text(
                '${_graphqlSchema!.typeCount} types',
                key: const ValueKey('api-graphql-schema-count'),
                style: HtkType.label.copyWith(color: c.signal),
              ),
            const SizedBox(width: HtkSpace.x2),
            HtkButton(
              key: const ValueKey('api-graphql-schema'),
              label: _graphqlSchemaBusy ? 'Fetching…' : 'Fetch schema',
              icon: HtkIcon.download,
              kind: HtkButtonKind.quiet,
              onPressed: _graphqlSchemaBusy
                  ? null
                  : () => unawaited(_fetchGraphqlSchema(draft)),
            ),
          ],
        ),
        if (_graphqlSchemaError != null)
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Text(
              _graphqlSchemaError!,
              key: const ValueKey('api-graphql-schema-error'),
              style: HtkType.body.copyWith(color: c.danger, fontSize: 11),
            ),
          ),
        const SizedBox(height: HtkSpace.x1),
        Container(
          height: 220,
          decoration: BoxDecoration(
            color: c.canvas,
            border: Border.all(color: c.hairline),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: _usesMonaco(draft)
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
              : Padding(
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x1),
                  child: ApiVariableHover(
                    controller: _bodyText,
                    variables: _variables,
                    child: HtkTextField(
                      key: const ValueKey('api-graphql-query'),
                      controller: _bodyText,
                      placeholder: 'query { viewer { id } }',
                      maxLines: 20,
                      minHeight: 200,
                      style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                      onChanged: _onBodyTextChanged,
                    ),
                  ),
                ),
        ),
        const SizedBox(height: HtkSpace.x2),
        const HtkLabel('Persisted query ID (optional)'),
        const SizedBox(height: HtkSpace.x1),
        Container(
          decoration: BoxDecoration(
            color: c.canvas,
            border: Border.all(
              color: body.persistedQueryIdError != null ? c.danger : c.hairline,
            ),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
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
        if (body.persistedQueryIdError != null)
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Text(
              body.persistedQueryIdError!,
              key: const ValueKey('api-graphql-persisted-query-invalid'),
              style: HtkType.body.copyWith(color: c.danger, fontSize: 11),
            ),
          ),
        const SizedBox(height: HtkSpace.x2),
        Row(
          children: [
            const HtkLabel('Variables (JSON)'),
            const Spacer(),
            if (body.hasInvalidGraphqlVariables)
              Text(
                'Invalid JSON — {} will be sent',
                key: const ValueKey('api-graphql-variables-invalid'),
                style: HtkType.body.copyWith(color: c.warn, fontSize: 11),
              ),
          ],
        ),
        const SizedBox(height: HtkSpace.x1),
        Container(
          height: 140,
          decoration: BoxDecoration(
            color: c.canvas,
            border: Border.all(
              color: body.hasInvalidGraphqlVariables ? c.warn : c.hairline,
            ),
            borderRadius: const BorderRadius.all(HtkRadius.control),
          ),
          child: _usesMonaco(draft)
              ? MonacoPane(
                  key: ValueKey('api-graphql-vars-${draft.id}'),
                  text: body.graphqlVariables,
                  language: 'json',
                  controller: _graphqlMonaco,
                  variables: _monacoVariables(),
                  onReady: () => _graphqlMonacoReady = true,
                  onChanged: () => unawaited(_flushBody()),
                )
              : Padding(
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x1),
                  child: ApiVariableHover(
                    controller: _graphqlVariables,
                    variables: _variables,
                    child: HtkTextField(
                      key: const ValueKey('api-graphql-variables'),
                      controller: _graphqlVariables,
                      placeholder: '{\n  "id": 1\n}',
                      maxLines: 10,
                      minHeight: 120,
                      style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                      onChanged: (value) => _mutate(
                        (draft) => draft.spec.body.graphqlVariables = value,
                      ),
                    ),
                  ),
                ),
        ),
        const SizedBox(height: HtkSpace.x1),
        Text(
          body.usesPersistedQuery
              ? 'Sends {"extensions":{"persistedQuery":{"version":1,'
                    '"sha256Hash":"<id>"}}} with operationName and variables; '
                    'the full query text is not sent.'
              : 'Sent as {"query": …, "variables": …} with '
                    'application/json. A persisted query ID sends the '
                    'Apollo-style extensions payload instead.',
          key: const ValueKey('api-graphql-payload-help'),
          style: HtkType.body.copyWith(color: c.textTertiary, fontSize: 11),
        ),
      ],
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
  // Response
  // -------------------------------------------------------------------------

  GraphqlResponseValidation _graphqlValidationFor(
    ApiResponseView response,
    ApiRequest draft,
  ) {
    final query = draft.spec.body.text;
    if (_graphqlValidation == null ||
        _graphqlValidatedResponse != response ||
        _graphqlValidatedSchema != _graphqlSchema ||
        _graphqlValidatedQuery != query) {
      _graphqlValidation = validateGraphqlResponse(
        status: response.status,
        body: response.body,
        schema: _graphqlSchema,
        query: query,
      );
      _graphqlValidatedResponse = response;
      _graphqlValidatedSchema = _graphqlSchema;
      _graphqlValidatedQuery = query;
    }
    return _graphqlValidation!;
  }

  Widget _buildResponse(HtkPalette c) {
    final controller = widget.controller;
    final response = controller.response;
    final draft = controller.selectedDraft;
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
          if (_pluginTransformStatus != null &&
              !controller.sending &&
              controller.sendError == null)
            _InlineNotice(
              key: const ValueKey('api-plugin-transform-status'),
              color: c.info,
              text: _pluginTransformStatus!,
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
                    if (draft != null &&
                        draft.spec.body.mode == ApiBodyMode.graphql)
                      GraphqlResponseSummary(
                        key: ValueKey('api-graphql-response-${draft.id}'),
                        validation: _graphqlValidationFor(response, draft),
                      ),
                    Expanded(
                      child: BodyInspectorView(
                        key: const ValueKey('api-response-body'),
                        bytes: response.body,
                        contentType: response.headerValue('content-type'),
                        saveDirectory: controller.downloadDirectory,
                      ),
                    ),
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

  Widget _buildImportMenu(HtkPalette c) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        HtkSpace.x2,
        0,
        HtkSpace.x2,
        HtkSpace.x1,
      ),
      child: Container(
        key: const ValueKey('api-import-menu-panel'),
        decoration: BoxDecoration(
          color: c.surface,
          border: Border.all(color: c.borderStrong),
          borderRadius: const BorderRadius.all(HtkRadius.control),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _importOption(
              c,
              key: const ValueKey('api-import-auto'),
              label: 'Auto-detect',
              detail: 'Paste a document or path; detect Postman, OpenAPI, .http or Insomnia',
              onTap: () =>
                  _openImport(ApiImportFormat.values.first, auto: true),
            ),
            const Hairline(),
            _importOption(
              c,
              key: const ValueKey('api-import-postman'),
              label: 'Postman collection',
              detail: 'Collections, folders and requests',
              onTap: () => _openImport(ApiImportFormat.postman),
            ),
            _importOption(
              c,
              key: const ValueKey('api-import-openapi'),
              label: 'OpenAPI 3',
              detail: 'Generate requests from paths',
              onTap: () => _openImport(ApiImportFormat.openapi),
            ),
            _importOption(
              c,
              key: const ValueKey('api-import-http'),
              label: '.http file',
              detail: 'JetBrains / VS Code request files',
              onTap: () => _openImport(ApiImportFormat.httpFile),
            ),
            _importOption(
              c,
              key: const ValueKey('api-import-insomnia'),
              label: 'Insomnia export',
              detail: 'Insomnia v4 JSON export',
              onTap: () => _openImport(ApiImportFormat.insomnia),
            ),
          ],
        ),
      ),
    );
  }

  Widget _importOption(
    HtkPalette c, {
    required Key key,
    required String label,
    required String detail,
    required VoidCallback onTap,
  }) {
    return GestureDetector(
      key: key,
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: HtkSpace.x2,
          vertical: HtkSpace.x1,
        ),
        child: Row(
          children: [
            HtkGlyph(HtkIcon.folder, size: 14, color: c.signal),
            const SizedBox(width: HtkSpace.x2),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    label,
                    style: HtkType.bodyMedium.copyWith(color: c.textPrimary),
                  ),
                  Text(
                    detail,
                    maxLines: 2,
                    style: HtkType.body.copyWith(color: c.textTertiary),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  void _openImport(ApiImportFormat format, {bool auto = false}) {
    setState(() {
      _importMenuOpen = false;
      switch (format) {
        case ApiImportFormat.postman:
          _importOpen = true;
          _importError = null;
        case ApiImportFormat.openapi:
          _openApiInitialSource = '';
          _openApiInitialName = '';
          _openApiOpen = true;
        case ApiImportFormat.httpFile:
          _httpImportOpen = true;
          _httpImportError = null;
        case ApiImportFormat.insomnia:
          _insomniaImportOpen = true;
          _insomniaImportError = null;
      }
      if (auto) {
        _autoImportOpen = true;
        _autoImportError = null;
      }
    });
  }

  Future<void> _runAutoImport() async {
    final raw = _autoImportSource.text.trim();
    if (raw.isEmpty) {
      setState(() => _autoImportError = 'Paste a document or enter a path.');
      return;
    }
    setState(() {
      _autoImportBusy = true;
      _autoImportError = null;
    });
    try {
      var source = raw;
      if (!raw.contains('\n') &&
          !raw.startsWith('{') &&
          !raw.startsWith('[') &&
          File(raw).existsSync()) {
        source = await File(raw).readAsString();
      }
      final format = detectApiImportFormat(source);
      if (format == null) {
        throw const FormatException(
          'Could not detect the format. Choose Postman, OpenAPI, .http or '
          'Insomnia explicitly.',
        );
      }
      if (!mounted) return;
      final name = _autoImportName.text.trim();
      setState(() {
        _autoImportBusy = false;
        _autoImportOpen = false;
        switch (format) {
          case ApiImportFormat.postman:
            _importSource.text = source;
            _importName.text = name;
            _importOpen = true;
          case ApiImportFormat.openapi:
            _openApiInitialSource = source;
            _openApiInitialName = name;
            _openApiOpen = true;
          case ApiImportFormat.httpFile:
            _httpImportSource.text = source;
            _httpImportName.text = name;
            _httpImportOpen = true;
          case ApiImportFormat.insomnia:
            _insomniaImportSource.text = source;
            _insomniaImportName.text = name;
            _insomniaImportOpen = true;
        }
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _autoImportBusy = false;
        _autoImportError = _describe(error);
      });
    }
  }

  Widget _buildAutoImportOverlay(HtkPalette c) {
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-auto-import-panel'),
            width: 640,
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
                Row(
                  children: [
                    HtkGlyph(HtkIcon.folder, size: 18, color: c.signal),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      'Import from document or path',
                      style: HtkType.title.copyWith(color: c.textPrimary),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'Paste a Postman, OpenAPI, .http or Insomnia document, or '
                  'enter a path. The format is detected automatically.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Document or path'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x2,
                    vertical: HtkSpace.x1,
                  ),
                  child: HtkTextField(
                    key: const ValueKey('api-auto-import-source'),
                    controller: _autoImportSource,
                    placeholder: 'Paste JSON/YAML/.http or /path/to/file',
                    maxLines: 8,
                    minHeight: 168,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Name (optional)'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
                  child: HtkTextField(
                    key: const ValueKey('api-auto-import-name'),
                    controller: _autoImportName,
                    placeholder: 'Imported collection',
                  ),
                ),
                const SizedBox(height: HtkSpace.x4),
                Row(
                  children: [
                    HtkButton(
                      key: const ValueKey('api-auto-import-detect'),
                      label: _autoImportBusy ? 'Detecting…' : 'Detect & import',
                      icon: HtkIcon.chevronRight,
                      kind: HtkButtonKind.signal,
                      onPressed: _autoImportBusy
                          ? null
                          : () => unawaited(_runAutoImport()),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-auto-import-cancel'),
                      label: 'Cancel',
                      onPressed: _autoImportBusy
                          ? null
                          : () => setState(() => _autoImportOpen = false),
                    ),
                  ],
                ),
                if (_autoImportError != null) ...[
                  const SizedBox(height: HtkSpace.x2),
                  Text(
                    _autoImportError!,
                    key: const ValueKey('api-auto-import-error'),
                    style: HtkType.body.copyWith(color: c.danger),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildImportOverlay(HtkPalette c) {
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-postman-panel'),
            width: 640,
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
                Row(
                  children: [
                    HtkGlyph(HtkIcon.send, size: 18, color: c.signal),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      'Import Postman collection',
                      style: HtkType.title.copyWith(color: c.textPrimary),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'Paste a Collection v2.1 document or enter a path. Folders, '
                  'requests, query rows, headers, raw/urlencoded/formdata/JSON '
                  'bodies, basic/bearer auth and collection variables import; '
                  'unsupported fields are reported, never fatal.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Collection document or path'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x2,
                    vertical: HtkSpace.x1,
                  ),
                  child: HtkTextField(
                    key: const ValueKey('api-postman-source'),
                    controller: _importSource,
                    placeholder:
                        'Paste {"info": …} or /Users/me/Downloads/x.json',
                    maxLines: 8,
                    minHeight: 168,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Name (optional)'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
                  child: HtkTextField(
                    key: const ValueKey('api-postman-name'),
                    controller: _importName,
                    placeholder: 'Imported collection',
                  ),
                ),
                const SizedBox(height: HtkSpace.x4),
                Row(
                  children: [
                    HtkButton(
                      key: const ValueKey('api-postman-import'),
                      label: _importBusy ? 'Importing…' : 'Import',
                      icon: HtkIcon.chevronRight,
                      kind: HtkButtonKind.signal,
                      onPressed: _importBusy
                          ? null
                          : () => unawaited(_runImport()),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-postman-cancel'),
                      label: 'Cancel',
                      onPressed: _importBusy
                          ? null
                          : () => setState(() => _importOpen = false),
                    ),
                  ],
                ),
                if (_importError != null) ...[
                  const SizedBox(height: HtkSpace.x2),
                  Text(
                    _importError!,
                    key: const ValueKey('api-postman-error'),
                    style: HtkType.body.copyWith(color: c.danger),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildHttpImportOverlay(HtkPalette c) {
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-http-panel'),
            width: 640,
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
                Row(
                  children: [
                    HtkGlyph(HtkIcon.globe, size: 18, color: c.signal),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      'Import .http requests',
                      style: HtkType.title.copyWith(color: c.textPrimary),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'Paste a JetBrains/VS Code .http file or enter a path. '
                  'Methods, URLs, headers, variables and text/JSON bodies '
                  'import; response-handler and script blocks are ignored.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('.http document or path'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x2,
                    vertical: HtkSpace.x1,
                  ),
                  child: HtkTextField(
                    key: const ValueKey('api-http-source'),
                    controller: _httpImportSource,
                    placeholder:
                        'Paste @baseUrl = https://api.test … or '
                        '/Users/me/Downloads/requests.http',
                    maxLines: 8,
                    minHeight: 168,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Collection name (optional)'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
                  child: HtkTextField(
                    key: const ValueKey('api-http-name'),
                    controller: _httpImportName,
                    placeholder: 'Imported .http requests',
                  ),
                ),
                const SizedBox(height: HtkSpace.x4),
                Row(
                  children: [
                    HtkButton(
                      key: const ValueKey('api-http-import'),
                      label: _httpImportBusy ? 'Importing…' : 'Import',
                      icon: HtkIcon.chevronRight,
                      kind: HtkButtonKind.signal,
                      onPressed: _httpImportBusy
                          ? null
                          : () => unawaited(_runHttpImport()),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-http-cancel'),
                      label: 'Cancel',
                      onPressed: _httpImportBusy
                          ? null
                          : () => setState(() => _httpImportOpen = false),
                    ),
                  ],
                ),
                if (_httpImportError != null) ...[
                  const SizedBox(height: HtkSpace.x2),
                  Text(
                    _httpImportError!,
                    key: const ValueKey('api-http-error'),
                    style: HtkType.body.copyWith(color: c.danger),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildInsomniaImportOverlay(HtkPalette c) {
    return Positioned.fill(
      child: ColoredBox(
        color: c.canvas.withValues(alpha: 0.72),
        child: Center(
          child: Container(
            key: const ValueKey('api-insomnia-panel'),
            width: 640,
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
                Row(
                  children: [
                    HtkGlyph(HtkIcon.send, size: 18, color: c.signal),
                    const SizedBox(width: HtkSpace.x2),
                    Text(
                      'Import Insomnia export',
                      style: HtkType.title.copyWith(color: c.textPrimary),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'Paste an Insomnia v4 export or enter a path. Workspaces, '
                  'folders, requests, headers, query rows, JSON/text/form '
                  'bodies, common auth and base-environment variables import; '
                  'unsupported resources and fields are reported, never fatal.',
                  style: HtkType.body.copyWith(color: c.textSecondary),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Export document or path'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: HtkSpace.x2,
                    vertical: HtkSpace.x1,
                  ),
                  child: HtkTextField(
                    key: const ValueKey('api-insomnia-source'),
                    controller: _insomniaImportSource,
                    placeholder:
                        'Paste {"_type":"export", …} or '
                        '/Users/me/Downloads/insomnia.json',
                    maxLines: 8,
                    minHeight: 168,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ),
                const SizedBox(height: HtkSpace.x3),
                const HtkLabel('Collection name (optional)'),
                const SizedBox(height: HtkSpace.x1),
                Container(
                  decoration: BoxDecoration(
                    color: c.canvas,
                    border: Border.all(color: c.hairline),
                    borderRadius: const BorderRadius.all(HtkRadius.control),
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: HtkSpace.x2),
                  child: HtkTextField(
                    key: const ValueKey('api-insomnia-name'),
                    controller: _insomniaImportName,
                    placeholder: defaultInsomniaCollectionName,
                  ),
                ),
                const SizedBox(height: HtkSpace.x4),
                Row(
                  children: [
                    HtkButton(
                      key: const ValueKey('api-insomnia-import'),
                      label: _insomniaImportBusy ? 'Importing…' : 'Import',
                      icon: HtkIcon.chevronRight,
                      kind: HtkButtonKind.signal,
                      onPressed: _insomniaImportBusy
                          ? null
                          : () => unawaited(_runInsomniaImport()),
                    ),
                    const SizedBox(width: HtkSpace.x1),
                    HtkButton(
                      key: const ValueKey('api-insomnia-cancel'),
                      label: 'Cancel',
                      onPressed: _insomniaImportBusy
                          ? null
                          : () => setState(() => _insomniaImportOpen = false),
                    ),
                  ],
                ),
                if (_insomniaImportError != null) ...[
                  const SizedBox(height: HtkSpace.x2),
                  Text(
                    _insomniaImportError!,
                    key: const ValueKey('api-insomnia-error'),
                    style: HtkType.body.copyWith(color: c.danger),
                  ),
                ],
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
      child: HtkSelectableText(
        text,
        style: HtkType.body.copyWith(color: color, fontSize: 12),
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
          HtkSelectableText(
            comment.text,
            style: HtkType.body.copyWith(color: c.textSecondary),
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
          HtkSelectableText(
            message,
            style: HtkType.dataStyle.copyWith(color: c.textSecondary),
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
    return ListView(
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
                  child: HtkSelectableText(
                    header.key,
                    style: HtkType.dataStyle.copyWith(color: c.textSecondary),
                  ),
                ),
                const SizedBox(width: HtkSpace.x2),
                Expanded(
                  child: HtkSelectableText(
                    header.value,
                    style: HtkType.dataStyle.copyWith(color: c.textPrimary),
                  ),
                ),
              ],
            ),
          ),
      ],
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
