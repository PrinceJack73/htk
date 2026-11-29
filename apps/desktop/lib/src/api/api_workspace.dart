/// State shared by the API page and the rest of the shell.
///
/// Keeping collections, drafts, the last response and history here means a
/// rail switch does not throw away a half-written request, and a captured
/// exchange can be handed to the page without a second navigator.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';

import '../daemon/htk_client.dart';
import '../proto/htk.pb.dart' hide ApiHistoryEntry;
import 'api_environment_store.dart';
import 'api_history.dart';
import 'assertions.dart';
import 'api_models.dart';
import 'api_oauth.dart';
import 'api_secrets.dart';
import 'api_variables.dart';
import 'postman.dart';
import 'postman_environment.dart' as postman_env;

class ApiWorkspaceController extends ChangeNotifier {
  ApiWorkspaceController({
    this.downloadDirectory,
    SecretStore? secretStore,
    ApiEnvironmentStore? environmentStore,
    OAuth2TokenProvider? oauthTokens,
  }) : secretStore = secretStore ?? MemorySecretStore(),
       environmentStore = environmentStore ?? ApiEnvironmentStore() {
    oauth = oauthTokens ?? OAuth2TokenProvider(send: _sendOAuthDocument);
  }

  CaptureClient? _client;
  bool _connected = false;
  bool _loaded = false;
  bool _localLoaded = false;
  bool _disposed = false;

  /// Where Postman exports are written; tests inject a temp directory.
  final String? downloadDirectory;

  /// Keychain (macOS) or the injected in-memory store elsewhere.
  final SecretStore secretStore;
  final ApiEnvironmentStore environmentStore;
  late final OAuth2TokenProvider oauth;

  /// Environments and workspace globals, loaded from `~/.htk` independently of
  /// the daemon so the page works offline.
  List<ApiEnvironment> environments = const [];
  String? activeEnvironmentId;
  ApiGlobals globals = ApiGlobals();
  bool environmentsLoading = false;
  String? environmentsError;
  List<String> environmentWarnings = const [];
  String? environmentStatus;

  /// Variable names referenced by the last send that were not defined.
  List<String> variableWarnings = const [];
  final Set<String> _sessionSecrets = {};

  /// Secret variable keys currently persisted, per environment and for
  /// globals. Used to delete Keychain items when a variable is removed or
  /// loses its secret flag (the in-memory document may already be mutated).
  final Map<String, Set<String>> _storedEnvironmentSecrets = {};
  Set<String> _storedGlobalSecrets = {};

  List<ApiCollection> collections = const [];
  bool loadingCollections = false;
  String? collectionsError;

  String? selectedCollectionId;
  String? selectedRequestId;
  String? selectedFolderId;

  final Map<String, ApiRequest> _drafts = {};

  /// Saved document JSON per collection id, used for the unsaved indicator.
  final Map<String, String> _savedJson = {};

  ApiResponseView? response;

  /// Results of the draft's assertions for the last send.
  List<ApiTestResult> testResults = const [];
  bool sending = false;
  String? sendError;

  List<ApiHistoryEntry> history = const [];
  int historyTotal = 0;
  bool historyLoading = false;
  String? historyError;

  /// Last import warnings, shown by the page until the next import.
  List<String> importWarnings = const [];

  CaptureClient? get client => _client;
  bool get connected => _connected && _client != null;

  ApiCollection? get selectedCollection {
    final id = selectedCollectionId;
    if (id == null) return null;
    for (final collection in collections) {
      if (collection.id == id) return collection;
    }
    return null;
  }

  ApiEnvironment? get activeEnvironment {
    final id = activeEnvironmentId;
    if (id == null) return null;
    for (final environment in environments) {
      if (environment.id == id) return environment;
    }
    return null;
  }

  /// Display masking for values that have appeared during this session.
  String redactSecret(String text) {
    var redacted = text;
    for (final secret in _sessionSecrets) {
      if (secret.length >= 4) {
        redacted = redacted.replaceAll(secret, apiSecretMask);
      }
    }
    return redacted;
  }

  ApiRequest? get selectedStoredRequest {
    final collection = selectedCollection;
    final id = selectedRequestId;
    if (collection == null || id == null) return null;
    return collection.findRequest(id);
  }

  /// The editable draft for the selected request; null when nothing is open.
  ApiRequest? get selectedDraft {
    final id = selectedRequestId;
    if (id == null) return null;
    final existing = _drafts[id];
    if (existing != null) return existing;
    final stored = selectedStoredRequest;
    if (stored == null) return null;
    final draft = stored.copy();
    _drafts[id] = draft;
    return draft;
  }

  ApiItem? get selectedNode {
    final collection = selectedCollection;
    final folder = selectedFolderId;
    if (collection == null || folder == null) return null;
    return collection.findItem(folder);
  }

  void setClient(CaptureClient? client, {required bool connected}) {
    if (identical(client, _client) && connected == _connected) return;
    _client = client;
    _connected = connected;
    if (!connected) _loaded = false;
  }

  Future<void> ensureLoaded() async {
    if (!_localLoaded) await loadLocalVariables();
    if (_loaded || !connected) return;
    await Future.wait([loadCollections(), loadHistory()]);
  }

  // -------------------------------------------------------------------------
  // Environments, globals and secrets
  // -------------------------------------------------------------------------

  Future<void> loadLocalVariables() async {
    if (environmentsLoading) return;
    environmentsLoading = true;
    final warnings = <String>[];
    try {
      final loaded = await environmentStore.loadAll(warnings: warnings);
      environments = loaded;
      _storedEnvironmentSecrets
        ..clear()
        ..addEntries(
          loaded.map(
            (environment) =>
                MapEntry(environment.id, _secretKeys(environment.variables)),
          ),
        );
      globals = await environmentStore.loadGlobals(warnings: warnings);
      _storedGlobalSecrets = _secretKeys(globals.variables);
      if (activeEnvironmentId != null &&
          !environments.any((env) => env.id == activeEnvironmentId)) {
        activeEnvironmentId = null;
      }
      environmentWarnings = warnings;
      environmentStatus = null;
      _localLoaded = true;
    } catch (error) {
      environmentsError = _describe(error);
    } finally {
      environmentsLoading = false;
      _notify();
    }
  }

  void selectEnvironment(String? id) {
    activeEnvironmentId = id;
    _notify();
  }

  Future<ApiEnvironment> createEnvironment(String name) async {
    final environment = ApiEnvironment(
      name: name.trim().isEmpty ? 'New environment' : name.trim(),
    );
    environments = [...environments, environment];
    environmentsError = null;
    activeEnvironmentId = environment.id;
    _notify();
    await saveEnvironment(environment);
    return environment;
  }

  Future<void> renameEnvironment(
    ApiEnvironment environment,
    String name,
  ) async {
    final trimmed = name.trim();
    if (trimmed.isEmpty) return;
    environment.name = trimmed;
    await saveEnvironment(environment);
  }

  /// Persist one environment. Typed secret values are written to the secret
  /// store and removed from the JSON document before it touches disk.
  Future<bool> saveEnvironment(ApiEnvironment environment) async {
    final warnings = <String>[];
    final previousSecrets =
        _storedEnvironmentSecrets[environment.id] ?? const <String>{};
    final stillSecret = <String>{};
    for (final variable in environment.variables) {
      final key = variable.key.trim();
      if (!variable.secret || key.isEmpty) continue;
      stillSecret.add(key);
      if (variable.value.isNotEmpty) {
        final stored = await secretStore.write(
          apiEnvironmentSecretAccount(environment.id, key),
          variable.value,
        );
        if (!stored) {
          warnings.add(
            'Secret "$key" could not be stored; it will not be available '
            'after this session.',
          );
        }
        variable.value = '';
      }
    }
    for (final key in previousSecrets.difference(stillSecret)) {
      await secretStore.delete(
        apiEnvironmentSecretAccount(environment.id, key),
      );
    }
    final saved = await environmentStore.save(environment, warnings: warnings);
    if (!saved) {
      environmentsError = warnings.isEmpty
          ? 'Could not save the environment.'
          : warnings.last;
      _notify();
      return false;
    }
    final index = environments.indexWhere((item) => item.id == environment.id);
    if (index < 0) {
      environments = [...environments, environment];
    } else {
      final next = [...environments];
      next[index] = environment;
      environments = next;
    }
    environmentWarnings = warnings;
    _storedEnvironmentSecrets[environment.id] = stillSecret;
    environmentsError = null;
    environmentStatus = 'Saved "${environment.name}"';
    _notify();
    return true;
  }

  Future<bool> deleteEnvironment(ApiEnvironment environment) async {
    final warnings = <String>[];
    for (final variable in environment.variables) {
      if (!variable.secret || variable.key.trim().isEmpty) continue;
      await secretStore.delete(
        apiEnvironmentSecretAccount(environment.id, variable.key.trim()),
      );
    }
    final deleted = await environmentStore.delete(
      environment.id,
      warnings: warnings,
    );
    _storedEnvironmentSecrets.remove(environment.id);
    environments = environments
        .where((item) => item.id != environment.id)
        .toList();
    if (activeEnvironmentId == environment.id) activeEnvironmentId = null;
    environmentWarnings = warnings;
    environmentStatus = deleted ? 'Deleted "${environment.name}"' : null;
    environmentsError = deleted ? null : 'Could not delete the environment.';
    _notify();
    return deleted;
  }

  Future<bool> saveGlobals(ApiGlobals next) async {
    final warnings = <String>[];
    final previousSecrets = _storedGlobalSecrets;
    final stillSecret = <String>{};
    for (final variable in next.variables) {
      final key = variable.key.trim();
      if (!variable.secret || key.isEmpty) continue;
      stillSecret.add(key);
      if (variable.value.isNotEmpty) {
        final stored = await secretStore.write(
          apiGlobalsSecretAccount(key),
          variable.value,
        );
        if (!stored) {
          warnings.add('Secret "$key" could not be stored.');
        }
        variable.value = '';
      }
    }
    for (final key in previousSecrets.difference(stillSecret)) {
      await secretStore.delete(apiGlobalsSecretAccount(key));
    }
    final saved = await environmentStore.saveGlobals(next, warnings: warnings);
    if (saved) {
      globals = next;
      _storedGlobalSecrets = stillSecret;
      environmentWarnings = warnings;
      environmentsError = null;
      environmentStatus = 'Saved globals';
      _notify();
    } else {
      environmentsError = warnings.isEmpty
          ? 'Could not save globals.'
          : warnings.last;
      _notify();
    }
    return saved;
  }

  Future<ApiEnvironment> importPostmanEnvironment(
    String source, {
    String? name,
  }) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('Paste a Postman environment or a path.');
    }
    final document = trimmed.startsWith('{') || trimmed.startsWith('[')
        ? trimmed
        : File(trimmed).readAsStringSync();
    final result = postman_env.importPostmanEnvironment(
      document,
      fallbackName: name?.trim().isNotEmpty == true
          ? name!.trim()
          : 'Imported environment',
    );
    if (name?.trim().isNotEmpty == true) {
      result.environment.name = name!.trim();
    }
    // Secrets are empty in the document; an imported secret has no value
    // until the user types one. Keep the flag so the Keychain path is used.
    await saveEnvironment(result.environment);
    environmentWarnings = result.warnings;
    _notify();
    return result.environment;
  }

  Future<String> exportPostmanEnvironment(ApiEnvironment environment) async {
    final path =
        '${downloadDirectory ?? _defaultDownloadDirectory()}'
        '${Platform.pathSeparator}'
        'htk-${safeApiFileName(environment.name)}.postman_environment.json';
    final file = File(path);
    file.parent.createSync(recursive: true);
    file.writeAsStringSync(
      postman_env.encodePostmanEnvironment(environment),
      flush: true,
    );
    environmentStatus = 'Exported environment to $path';
    _notify();
    return path;
  }

  static Set<String> _secretKeys(Iterable<ApiVariable> variables) => {
    for (final variable in variables)
      if (variable.secret && variable.key.isNotEmpty) variable.key.trim(),
  };

  /// Read the secrets needed for a request. Later scopes win, matching the
  /// variable precedence (request → environment → globals).
  Future<(Map<String, String>, Set<String>)> _readSecrets(
    ApiRequest request, {
    ApiEnvironment? environment,
  }) async {
    final values = <String, String>{};
    final names = <String>{};
    Future<void> read(String account, String key) async {
      final stored = await secretStore.read(account);
      if (stored != null && stored.isNotEmpty) {
        values[key] = stored;
        names.add(key);
      }
    }

    for (final variable in globals.variables) {
      if (!variable.secret || !variable.enabled || variable.key.isEmpty) {
        continue;
      }
      await read(
        apiGlobalsSecretAccount(variable.key.trim()),
        variable.key.trim(),
      );
    }
    if (environment != null) {
      for (final variable in environment.variables) {
        if (!variable.secret || !variable.enabled || variable.key.isEmpty) {
          continue;
        }
        await read(
          apiEnvironmentSecretAccount(environment.id, variable.key.trim()),
          variable.key.trim(),
        );
      }
    }
    for (final variable in request.variables) {
      if (!variable.secret || !variable.enabled || variable.key.isEmpty) {
        continue;
      }
      await read(
        apiRequestSecretAccount(request.id, variable.key.trim()),
        variable.key.trim(),
      );
    }
    return (values, names);
  }

  /// Build the exact JSON `SendApiRequest` receives, resolving variables,
  /// auth and OAuth before the call.
  Future<Map<String, dynamic>> buildSendDocument(
    ApiRequest draft,
    ApiCollection collection, {
    ApiEnvironment? environment,
  }) async {
    final env =
        environment ?? (activeEnvironmentId == null ? null : activeEnvironment);
    final (secrets, secretNames) = await _readSecrets(draft, environment: env);
    final scope = apiBuildVariableScope(
      request: draft,
      collection: collection,
      environment: env,
      globals: globals,
      resolvedSecrets: secrets,
      secretNames: secretNames,
    );
    final resolved = draft.resolveStrings(scope.resolve);
    final resolvedCollectionAuth = collection.auth.resolveStrings(
      scope.resolve,
    );
    final effectiveAuth = resolved.auth.effective(
      collection: resolvedCollectionAuth,
    );
    String? oauthHeader;
    if (effectiveAuth.type == ApiAuthType.oauth2) {
      oauthHeader = await oauth.obtain(effectiveAuth);
    }
    final document = resolved.toSendJson(
      collection: collection,
      oauthToken: oauthHeader,
      resolvedAuth: effectiveAuth,
    );
    final warnings = <String>[
      ...scope.warnings,
      if (draft.spec.body.hasInvalidGraphqlVariables)
        'GraphQL variables are not valid JSON; {} was sent.',
    ];
    variableWarnings = warnings;
    _sessionSecrets.addAll(secrets.values);
    _notify();
    return document;
  }

  Future<ApiResponseView> _sendOAuthDocument(String document) async {
    final client = _client;
    if (client == null || !_connected) {
      throw OAuth2Exception('Connect to the daemon to obtain a token.');
    }
    return ApiResponseView.fromProto(await client.sendApiRequest(document));
  }

  /// Validate multipart rows before a send so a missing file is a clear error
  /// instead of a daemon-side failure.
  String? validateForSend(ApiRequest draft) {
    if (draft.spec.body.mode != ApiBodyMode.multipart) return null;
    final enabled = draft.spec.body.multipart
        .where((field) => field.enabled && field.name.isNotEmpty)
        .toList();
    if (enabled.isEmpty) {
      return 'Multipart body has no enabled fields.';
    }
    for (final field in enabled) {
      if (!field.isFile) continue;
      if (field.path.trim().isEmpty) {
        return 'Multipart file field "${field.name}" has no file path.';
      }
      final path = field.path.trim();
      if (!path.startsWith('~') && !File(path).existsSync()) {
        return 'Multipart file "${field.path}" does not exist.';
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Collections
  // -------------------------------------------------------------------------

  Future<void> loadCollections({bool force = false}) async {
    if (loadingCollections) return;
    final client = _client;
    if (client == null || !_connected) {
      _loaded = false;
      _notify();
      return;
    }
    if (_loaded && !force) return;
    loadingCollections = true;
    collectionsError = null;
    _notify();
    try {
      final documents = await client.listApiCollections();
      final next = <ApiCollection>[];
      for (final document in documents) {
        final warnings = <String>[];
        final collection = ApiCollection.fromJsonString(
          document.document,
          warnings: warnings,
        );
        if (document.id.isNotEmpty) collection.id = document.id;
        if (document.name.isNotEmpty) collection.name = document.name;
        collection.updatedAtUnixMs = document.updatedAtUnixMs.toInt();
        next.add(collection);
        _savedJson[collection.id] = collection.toJsonString();
      }
      // Keep local-only drafts (a captured request, an offline creation or a
      // just-imported collection that has not reached the daemon yet) while
      // replacing the daemon-backed tree.
      final remoteIds = {for (final collection in next) collection.id};
      for (final local in collections) {
        if (remoteIds.contains(local.id)) continue;
        if (_savedJson.containsKey(local.id)) continue;
        next.add(local);
      }
      collections = next;
      _loaded = true;
      _reconcileSelection();
    } catch (error) {
      collectionsError = _describe(error);
    } finally {
      loadingCollections = false;
      _notify();
    }
  }

  void _reconcileSelection() {
    if (collections.isEmpty) {
      selectedCollectionId = null;
      selectedRequestId = null;
      selectedFolderId = null;
      return;
    }
    if (!collections.any(
      (collection) => collection.id == selectedCollectionId,
    )) {
      selectedCollectionId = collections.first.id;
      selectedRequestId = null;
      selectedFolderId = null;
      return;
    }
    final collection = selectedCollection;
    if (collection == null) return;
    if (selectedRequestId != null &&
        collection.findRequest(selectedRequestId!) == null) {
      selectedRequestId = null;
    }
    if (selectedFolderId != null &&
        collection.findItem(selectedFolderId!)?.isFolder != true) {
      selectedFolderId = null;
    }
  }

  void selectCollection(ApiCollection collection) {
    selectedCollectionId = collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    _notify();
  }

  void selectFolder(ApiFolder folder) {
    selectedCollectionId = selectedCollection?.id ?? selectedCollectionId;
    selectedFolderId = folder.id;
    selectedRequestId = null;
    _notify();
  }

  void selectRequest(ApiRequest request) {
    final collection = selectedCollection;
    selectedCollectionId = collection?.id ?? selectedCollectionId;
    selectedRequestId = request.id;
    selectedFolderId = collection?.parentFolder(request.id)?.id;
    _notify();
  }

  Future<ApiCollection> createCollection(String name) async {
    final collection = ApiCollection(
      name: name.trim().isEmpty ? 'New collection' : name.trim(),
    );
    collections = [...collections, collection];
    _savedJson.remove(collection.id);
    selectedCollectionId = collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    _notify();
    await saveCollection(collection);
    return collection;
  }

  Future<bool> saveCollection(ApiCollection collection) async {
    final client = _client;
    if (client == null || !_connected) {
      _notify();
      return false;
    }
    collectionsError = null;
    try {
      final saved = await client.saveApiCollection(
        ApiCollectionDocument(
          id: collection.id,
          name: collection.name,
          document: collection.toJsonString(),
        ),
      );
      if (saved.id.isNotEmpty && saved.id != collection.id) {
        final previous = collection.id;
        collection.id = saved.id;
        _savedJson.remove(previous);
        if (selectedCollectionId == previous) selectedCollectionId = saved.id;
      }
      if (saved.name.isNotEmpty) collection.name = saved.name;
      collection.updatedAtUnixMs = saved.updatedAtUnixMs.toInt();
      _savedJson[collection.id] = collection.toJsonString();
      _replaceCollection(collection);
      _notify();
      return true;
    } catch (error) {
      collectionsError = _describe(error);
      _notify();
      return false;
    }
  }

  void _replaceCollection(ApiCollection collection) {
    final index = collections.indexWhere((item) => item.id == collection.id);
    if (index < 0) {
      collections = [...collections, collection];
    } else {
      final next = [...collections];
      next[index] = collection;
      collections = next;
    }
  }

  Future<void> renameCollection(ApiCollection collection, String name) async {
    final trimmed = name.trim();
    if (trimmed.isEmpty) return;
    collection.name = trimmed;
    _notify();
    await saveCollection(collection);
  }

  Future<void> deleteCollection(ApiCollection collection) async {
    final client = _client;
    if (client != null && _connected) {
      try {
        await client.deleteApiCollection(collection.id);
      } catch (error) {
        collectionsError = _describe(error);
        _notify();
        return;
      }
    }
    collections = collections
        .where((item) => item.id != collection.id)
        .toList();
    _savedJson.remove(collection.id);
    for (final request in collection.requests) {
      _drafts.remove(request.id);
    }
    _reconcileSelection();
    _notify();
  }

  Future<ApiRequest> addRequest({String? name}) async {
    final collection = selectedCollection;
    if (collection == null) {
      final created = await createCollection('New collection');
      return addRequestTo(created, name: name, folderId: null);
    }
    return addRequestTo(collection, name: name, folderId: selectedFolderId);
  }

  Future<ApiRequest> addRequestTo(
    ApiCollection collection, {
    String? name,
    String? folderId,
  }) async {
    final request = ApiRequest(name: name ?? 'New request');
    collection.addItem(request, folderId: folderId);
    _drafts[request.id] = request.copy();
    selectedCollectionId = collection.id;
    selectedRequestId = request.id;
    selectedFolderId = folderId;
    _notify();
    await saveCollection(collection);
    return request;
  }

  Future<ApiFolder> addFolder({String? name}) async {
    final collection = selectedCollection;
    if (collection == null) {
      final created = await createCollection('New collection');
      return addFolderTo(created, name: name);
    }
    return addFolderTo(collection, name: name, folderId: selectedFolderId);
  }

  Future<ApiFolder> addFolderTo(
    ApiCollection collection, {
    String? name,
    String? folderId,
  }) async {
    final folder = ApiFolder(name: name ?? 'New folder');
    collection.addItem(folder, folderId: folderId);
    selectedCollectionId = collection.id;
    selectedFolderId = folder.id;
    selectedRequestId = null;
    _notify();
    await saveCollection(collection);
    return folder;
  }

  Future<void> renameItem(ApiItem item, String name) async {
    final collection = selectedCollection;
    final trimmed = name.trim();
    if (collection == null || trimmed.isEmpty) return;
    if (item is ApiRequest) {
      item.name = trimmed;
      final draft = _drafts[item.id];
      if (draft != null) draft.name = trimmed;
    } else if (item is ApiFolder) {
      item.name = trimmed;
    }
    _notify();
    await saveCollection(collection);
  }

  Future<void> deleteItem(ApiItem item) async {
    final collection = selectedCollection;
    if (collection == null) return;
    collection.removeItem(item.id);
    _drafts.remove(item.id);
    if (selectedRequestId == item.id) selectedRequestId = null;
    if (selectedFolderId == item.id) selectedFolderId = null;
    _notify();
    await saveCollection(collection);
  }

  ApiRequest draftFor(ApiRequest request) {
    final existing = _drafts[request.id];
    if (existing != null) return existing;
    final draft = request.copy();
    _drafts[request.id] = draft;
    return draft;
  }

  void updateDraft(ApiRequest draft) {
    _drafts[draft.id] = draft;
    _notify();
  }

  /// Tests are part of the draft; changing them invalidates prior results.
  void updateTests(ApiRequest draft, List<ApiAssertion> tests) {
    draft.tests = tests;
    _drafts[draft.id] = draft;
    testResults = const [];
    _notify();
  }

  bool isRequestDirty(ApiRequest draft) {
    final collection = selectedCollection;
    final stored = collection?.findRequest(draft.id);
    if (stored == null) return true;
    return jsonEncode(stored.toJson()) != jsonEncode(draft.toJson());
  }

  bool isCollectionDirty(ApiCollection collection) =>
      _savedJson[collection.id] != collection.toJsonString();

  Future<bool> saveRequest(ApiRequest draft) async {
    final collection = selectedCollection;
    if (collection == null) return false;
    final parent = collection.parentFolder(draft.id);
    collection.upsertRequest(
      draft.copy(),
      folderId: parent?.id ?? selectedFolderId,
    );
    _drafts[draft.id] = draft.copy();
    _notify();
    return saveCollection(collection);
  }

  // -------------------------------------------------------------------------
  // Captured requests and history reopen
  // -------------------------------------------------------------------------

  Future<ApiRequest> openDraft(
    ApiRequest request, {
    String collectionName = 'Captured requests',
  }) async {
    ApiCollection? collection = selectedCollection;
    if (collection == null) {
      if (collections.isNotEmpty) {
        collection = collections.first;
      } else {
        collection = ApiCollection(name: collectionName);
        collections = [...collections, collection];
      }
      selectedCollectionId = collection.id;
    }
    final draft = request.copy();
    collection.addItem(draft);
    _drafts[draft.id] = draft.copy();
    selectedRequestId = draft.id;
    selectedFolderId = null;
    _notify();
    return draft;
  }

  bool reopenHistory(ApiHistoryEntry entry) {
    final request = entry.toRequest();
    if (request == null) {
      historyError = 'This history entry has an unreadable request document.';
      _notify();
      return false;
    }
    request.name = entry.label.isEmpty ? 'History request' : entry.label;
    unawaited(openDraft(request, collectionName: 'History'));
    return true;
  }

  // -------------------------------------------------------------------------
  // Send
  // -------------------------------------------------------------------------

  Future<void> send(ApiRequest draft, ApiCollection collection) async {
    final client = _client;
    if (client == null || !_connected) {
      sendError = 'Connect to the daemon to send requests.';
      _notify();
      return;
    }
    final validationError = validateForSend(draft);
    if (validationError != null) {
      sendError = validationError;
      _notify();
      return;
    }
    sending = true;
    sendError = null;
    response = null;
    testResults = const [];
    variableWarnings = const [];
    _notify();
    try {
      final document = jsonEncode(await buildSendDocument(draft, collection));
      final result = await client.sendApiRequest(document);
      response = ApiResponseView.fromProto(result);
      testResults = evaluateApiAssertions(
        draft.tests,
        status: response!.status,
        durationMs: response!.durationMs,
        headers: response!.headers,
        body: response!.body,
        contentType: response!.headerValue('content-type'),
      );
    } catch (error) {
      sendError = _describe(error);
    } finally {
      sending = false;
      _notify();
    }
    if (response != null) {
      await loadHistory();
    }
  }

  // -------------------------------------------------------------------------
  // History
  // -------------------------------------------------------------------------

  Future<void> loadHistory({bool append = false, int limit = 50}) async {
    final client = _client;
    if (client == null || !_connected) {
      history = const [];
      historyTotal = 0;
      _notify();
      return;
    }
    if (historyLoading) return;
    historyLoading = true;
    historyError = null;
    _notify();
    try {
      final offset = append ? history.length : 0;
      final result = await client.listApiHistory(offset: offset, limit: limit);
      final page = ApiHistoryPage.fromProto(
        result,
        offset: offset,
        limit: limit,
      );
      if (append) {
        final seen = {for (final entry in history) entry.id};
        history = [
          ...history,
          for (final entry in page.entries)
            if (seen.add(entry.id)) entry,
        ];
      } else {
        history = page.entries;
      }
      historyTotal = page.total;
    } catch (error) {
      historyError = _describe(error);
    } finally {
      historyLoading = false;
      _notify();
    }
  }

  Future<void> clearHistory() async {
    final client = _client;
    if (client == null || !_connected) {
      historyError = 'Connect to the daemon to clear history.';
      _notify();
      return;
    }
    try {
      await client.clearApiHistory();
      history = const [];
      historyTotal = 0;
      historyError = null;
    } catch (error) {
      historyError = _describe(error);
    }
    _notify();
  }

  // -------------------------------------------------------------------------
  // Postman
  // -------------------------------------------------------------------------

  Future<List<String>> importPostman(String source, {String? name}) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('Paste a Postman collection or a path.');
    }
    final document = trimmed.startsWith('{') || trimmed.startsWith('[')
        ? trimmed
        : File(trimmed).readAsStringSync();
    final result = importPostmanCollection(
      document,
      fallbackName: name?.trim().isNotEmpty == true
          ? name!.trim()
          : 'Imported collection',
    );
    if (name?.trim().isNotEmpty == true) result.collection.name = name!.trim();
    collections = [...collections, result.collection];
    _savedJson.remove(result.collection.id);
    selectedCollectionId = result.collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    importWarnings = result.warnings;
    _notify();
    if (connected) {
      await saveCollection(result.collection);
    } else {
      importWarnings = [
        ...result.warnings,
        'Offline: the imported collection is local until the daemon reconnects.',
      ];
    }
    return importWarnings;
  }

  Future<String> exportPostman(ApiCollection collection) async {
    final directory = downloadDirectory ?? _defaultDownloadDirectory();
    final path =
        '$directory${Platform.pathSeparator}'
        '${apiPostmanFileName(collection.name)}';
    final file = File(path);
    file.parent.createSync(recursive: true);
    file.writeAsStringSync(encodePostmanCollection(collection), flush: true);
    return path;
  }

  static String _defaultDownloadDirectory() {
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

  static String _describe(Object error) {
    final text = error.toString();
    if (text.startsWith('Exception: ')) return text.substring(11);
    if (text.startsWith('OAuth2Exception: ')) return text.substring(17);
    return text;
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
