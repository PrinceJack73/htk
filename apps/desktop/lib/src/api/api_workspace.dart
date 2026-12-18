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

import '../app_version.dart';
import '../auth/cookie_jar.dart';
import '../daemon/htk_client.dart';
import '../platform/platform_paths.dart';
import '../proto/htk.pb.dart' hide ApiHistoryEntry;
import '../share/team_bundle.dart';
import 'api_environment_store.dart';
import 'api_history.dart';
import 'api_runner.dart';
import '../graphql/query_validation.dart';
import '../graphql/schema.dart';
import 'assertions.dart';
import 'bruno_import.dart';
import 'curl_import.dart';
import 'har_collection_import.dart' as har_import;
import 'requestly_import.dart' as requestly_import;
import 'api_models.dart';
import 'api_oauth.dart';
import 'api_secrets.dart';
import 'api_session.dart';
import 'api_session_store.dart';
import 'api_variables.dart';
import 'http_file_import.dart';
import 'insomnia_import.dart';
import 'openapi.dart';
import 'postman.dart';
import 'postman_environment.dart' as postman_env;

/// Result of merging a decrypted team bundle into the workspace.
class TeamBundleImportSummary {
  const TeamBundleImportSummary({
    required this.added,
    required this.renamed,
    required this.collectionNames,
    required this.warnings,
  });

  /// Collections appended to the workspace (whether or not the daemon save
  /// succeeded; offline imports remain local).
  final int added;

  /// Collections whose incoming id already existed and were therefore given a
  /// fresh local id before saving.
  final int renamed;

  final List<String> collectionNames;
  final List<String> warnings;

  bool get hasWarnings => warnings.isNotEmpty;
}

class ApiWorkspaceController extends ChangeNotifier {
  ApiWorkspaceController({
    this.downloadDirectory,
    this.teamBundleFileWriter,
    this.teamBundleWorkFactor = teamBundleKdfIterations,
    SecretStore? secretStore,
    ApiEnvironmentStore? environmentStore,
    ApiSessionStore? sessionStore,
    OAuth2TokenProvider? oauthTokens,
    CookieJarStore? cookieJarStore,
  }) : secretStore = secretStore ?? MemorySecretStore(),
       environmentStore = environmentStore ?? ApiEnvironmentStore(),
       cookieJarStore = cookieJarStore ?? CookieJarStore() {
    final sessionParent = File(this.environmentStore.directory).parent.path;
    this.sessionStore =
        sessionStore ??
        ApiSessionStore(
          secretStore: this.secretStore,
          path: '$sessionParent${Platform.pathSeparator}api-sessions.json',
        );
    oauth = oauthTokens ?? OAuth2TokenProvider(send: _sendOAuthDocument);
  }

  CaptureClient? _client;
  bool _connected = false;
  bool _loaded = false;
  bool _localLoaded = false;
  bool _disposed = false;

  /// Where Postman exports are written; tests inject a temp directory.
  final String? downloadDirectory;

  /// Optional writer for encrypted team bundles. Tests inject a fake so the
  /// dialog can be exercised without touching the real Downloads folder.
  final TeamBundleFileWriter? teamBundleFileWriter;

  /// PBKDF2 work factor for exports. Kept out of the UI; tests lower it to keep
  /// widget tests fast while production uses [teamBundleKdfIterations].
  final int teamBundleWorkFactor;

  /// Path of the most recent encrypted bundle export.
  String? lastTeamBundlePath;

  /// Keychain (macOS) or the injected in-memory store elsewhere.
  final SecretStore secretStore;
  final ApiEnvironmentStore environmentStore;

  /// Local capture cookie jar. Tests inject a temp file; production uses
  /// `~/.htk/cookies.json`.
  final CookieJarStore cookieJarStore;

  /// One active secure session per collection. Metadata lives beside the
  /// environment files; tokens live in [secretStore].
  late final ApiSessionStore sessionStore;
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

  /// Session lookup/injection notes from the last send (expired, cleared,
  /// origin not allowed) without any token values.
  List<String> sessionWarnings = const [];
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

  // Granular change signals so the API page can rebuild only the region whose
  // data changed. The public [ChangeNotifier] still fires for every mutation
  // for compatibility with existing listeners (session panel, tests).
  final ValueNotifier<int> _builderRevision = ValueNotifier<int>(0);
  final ValueNotifier<int> _responseRevision = ValueNotifier<int>(0);
  final ValueNotifier<int> _sidebarRevision = ValueNotifier<int>(0);

  /// Changes that can affect the request builder (selected draft, draft
  /// content, test results, connection/variable scope previews).
  ValueListenable<int> get builderRevision => _builderRevision;

  /// Alias for draft-selection/listener consumers that only need request
  /// identity/content changes (plugin sandbox host).
  ValueListenable<int> get draftRevision => _builderRevision;

  /// Changes that can affect the response pane (response, sending/send error).
  ValueListenable<int> get responseRevision => _responseRevision;

  /// Changes that can affect the collection/history/runner sidebar.
  ValueListenable<int> get sidebarRevision => _sidebarRevision;

  /// Bumps only when the inputs to [previewVariables] change, so the builder
  /// can skip syncing variable highlights on ordinary keystrokes.
  int get variablePreviewRevision => _previewRevision;

  // Cached request JSON and dirty results. Drafts are mutated in place before
  // `updateDraft` is called, so draft content versions are tracked explicitly.
  final Map<String, int> _draftVersions = {};
  final Map<String, ({int version, ApiRequest draft, String json})>
  _draftJsonCache = {};
  final Map<String, String> _storedRequestJson = {};
  final Map<String, ({int version, ApiRequest draft, bool dirty})> _dirtyCache =
      {};

  // Variable-preview cache keyed by the scopes that can affect resolution.
  int _collectionVersion = 0;
  int _environmentVersion = 0;
  int _globalsVersion = 0;
  int _previewRevision = 0;
  String _lastPreviewRequestFingerprint = '';
  String? _previewCacheKey;
  Map<String, ApiVariablePreview>? _previewCache;

  ApiResponseView? response;

  /// Results of the draft's assertions for the last send.
  List<ApiTestResult> testResults = const [];

  /// Results of the draft's Extract rules for the last send.
  List<ApiExtractionResult> extractionResults = const [];
  bool sending = false;
  String? sendError;

  // -------------------------------------------------------------------------
  // Collection runner (configuration lives in memory only)
  // -------------------------------------------------------------------------

  /// The current or most recent run; null before the first run.
  ApiCollectionRun? run;
  bool _runActive = false;
  bool _stopRunRequested = false;
  String? runError;

  /// Target folder inside [selectedCollection]; null runs the whole collection.
  String? runTargetFolderId;
  int runIterations = 1;
  bool runStopOnFailure = false;

  /// Optional CSV/JSON data-file path and its inline validation state.
  String runDataPath = '';
  String? runDataError;
  ApiRunData? runDataPreview;

  /// Warnings from the last Postman export (e.g. Extract rules are omitted).
  List<String> lastExportWarnings = const [];

  bool get running => _runActive;

  List<ApiHistoryEntry> history = const [];
  int historyTotal = 0;
  bool historyLoading = false;
  String? historyError;

  /// Last import warnings, shown by the page until the next import.
  List<String> importWarnings = const [];

  CaptureClient? get client => _client;
  bool get connected => _connected && _client != null;

  /// True when the connected client implements the streaming RPC.
  bool get canStreamApi => connected && _client is HtkClient;

  Stream<ApiStreamEvent> streamApiRequest(String document) {
    final client = _client;
    if (client is! HtkClient) {
      throw UnsupportedError('StreamApiRequest is not available');
    }
    return client.streamApiRequest(document);
  }

  /// True when the connected client implements the bidi RPC.
  bool get canBidiApi => connected && _client is HtkClient;

  Stream<ApiStreamEvent> bidiApiRequest(
    Stream<ApiStreamClientMessage> messages,
  ) {
    final client = _client;
    if (client is! HtkClient) {
      throw UnsupportedError('BidiApiRequest is not available');
    }
    return client.bidiApiRequest(messages);
  }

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

  /// Display-only preview of every variable in scope for the selected draft.
  ///
  /// This mirrors the send-time precedence (request → environment → collection
  /// → globals) but never reads the Keychain, mutates a document or sends
  /// anything: secret values are masked in the returned previews.
  Map<String, ApiVariablePreview> previewVariables() {
    final request = selectedDraft;
    if (request == null) return const {};
    final requestFingerprint = _apiVariablesFingerprint(request.variables);
    _lastPreviewRequestFingerprint = requestFingerprint;
    final key =
        '${request.id}\u0001'
        '$requestFingerprint\u0001'
        '${selectedCollectionId ?? ''}\u0001$_collectionVersion\u0001'
        '${activeEnvironmentId ?? ''}\u0001$_environmentVersion\u0001'
        '$_globalsVersion';
    if (key == _previewCacheKey && _previewCache != null) {
      return _previewCache!;
    }
    final preview = apiPreviewVariables(
      request: request,
      collection: selectedCollection,
      environment: activeEnvironment,
      globals: globals,
    );
    _previewCacheKey = key;
    _previewCache = preview;
    return preview;
  }

  static String _apiVariablesFingerprint(Iterable<ApiVariable> variables) {
    if (variables.isEmpty) return '';
    final buffer = StringBuffer();
    for (final variable in variables) {
      buffer
        ..write(variable.id)
        ..write('\u0002')
        ..write(variable.key)
        ..write('\u0002')
        ..write(variable.value)
        ..write('\u0002')
        ..write(variable.enabled ? '1' : '0')
        ..write(variable.secret ? '1' : '0')
        ..write('\u0003');
    }
    return buffer.toString();
  }

  /// Display-only preview of one `{{name}}`, or an undefined preview when no
  /// scope defines it. See [previewVariables].
  ApiVariablePreview previewVariable(String name) {
    final key = name.trim();
    return previewVariables()[key] ?? ApiVariablePreview(name: key);
  }

  /// Display masking for values that have appeared during this session.
  String redactSecret(String text) {
    var redacted = text;
    // Longest first so a secret that contains another secret is masked
    // completely. Mask any non-empty value: even a very short session token
    // must never survive in a report or error string.
    final secrets = [
      for (final secret in _sessionSecrets)
        if (secret.isNotEmpty) secret,
    ]..sort((left, right) => right.length.compareTo(left.length));
    for (final secret in secrets) {
      redacted = redacted.replaceAll(secret, apiSecretMask);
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
    _notify();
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
      // One-time migration from builds that copied imported server variables
      // into both globals and an environment: the two copies shared their
      // variable id. Drop only those exact duplicate global rows.
      final environmentVariableIds = <String>{
        for (final environment in environments)
          for (final variable in environment.variables)
            if (variable.key.trim().isNotEmpty)
              '${variable.key.trim()}\u0000${variable.id}',
      };
      final keptGlobals = [
        for (final variable in globals.variables)
          if (!environmentVariableIds.contains(
            '${variable.key.trim()}\u0000${variable.id}',
          ))
            variable.copy(),
      ];
      if (keptGlobals.length != globals.variables.length) {
        final cleaned = ApiGlobals(variables: keptGlobals);
        final saved = await environmentStore.saveGlobals(
          cleaned,
          warnings: warnings,
        );
        if (saved) globals = cleaned;
      }
      _storedGlobalSecrets = _secretKeys(globals.variables);
      _environmentVersion++;
      _previewRevision++;
      _globalsVersion++;
      _previewRevision++;
      final storedActive = await environmentStore.loadActiveEnvironmentId(
        warnings: warnings,
      );
      final hadActiveRecord = environmentStore.hasActiveEnvironmentRecord();
      if (storedActive != null &&
          environments.any((env) => env.id == storedActive)) {
        activeEnvironmentId = storedActive;
      } else {
        if (activeEnvironmentId != null &&
            !environments.any((env) => env.id == activeEnvironmentId)) {
          activeEnvironmentId = null;
        }
        // First run after upgrading from a build that did not persist the
        // selection: adopt the only environment so collection variables keep
        // resolving. An explicit "No environment" choice is preserved.
        if (activeEnvironmentId == null &&
            environments.length == 1 &&
            !hadActiveRecord) {
          activeEnvironmentId = environments.single.id;
          _persistActiveEnvironment(activeEnvironmentId);
        }
      }
      environmentWarnings = warnings;
      environmentStatus = null;
      _localLoaded = true;
    } catch (error) {
      environmentsError = _describe(error);
    } finally {
      environmentsLoading = false;
      _notify(builder: true, response: false, sidebar: true);
    }
  }

  void _persistActiveEnvironment(String? id) {
    unawaited(environmentStore.saveActiveEnvironmentId(id));
  }

  void selectEnvironment(String? id) {
    activeEnvironmentId = id;
    _environmentVersion++;
    _previewRevision++;
    _persistActiveEnvironment(id);
    _notify(builder: true, response: false, sidebar: true);
  }

  Future<ApiEnvironment> createEnvironment(String name) async {
    final environment = ApiEnvironment(
      name: name.trim().isEmpty ? 'New environment' : name.trim(),
    );
    environments = [...environments, environment];
    _environmentVersion++;
    _previewRevision++;
    environmentsError = null;
    activeEnvironmentId = environment.id;
    _persistActiveEnvironment(environment.id);
    _notify(builder: true, response: false, sidebar: true);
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
    _environmentVersion++;
    _previewRevision++;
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
      _notify(builder: true, response: false, sidebar: true);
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
    _notify(builder: true, response: false, sidebar: true);
    return true;
  }

  Future<bool> deleteEnvironment(ApiEnvironment environment) async {
    final warnings = <String>[];
    _environmentVersion++;
    _previewRevision++;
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
    if (activeEnvironmentId == environment.id) {
      activeEnvironmentId = null;
      _persistActiveEnvironment(null);
    }
    environmentWarnings = warnings;
    environmentStatus = deleted ? 'Deleted "${environment.name}"' : null;
    environmentsError = deleted ? null : 'Could not delete the environment.';
    _notify(builder: true, response: false, sidebar: true);
    return deleted;
  }

  Future<bool> saveGlobals(ApiGlobals next) async {
    final warnings = <String>[];
    _globalsVersion++;
    _previewRevision++;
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
      _notify(builder: true, response: false, sidebar: true);
    } else {
      environmentsError = warnings.isEmpty
          ? 'Could not save globals.'
          : warnings.last;
      _notify(builder: true, response: false, sidebar: true);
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
    _environmentVersion++;
    _previewRevision++;
    _notify(builder: true, response: false, sidebar: true);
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
    _notify(builder: false, response: false, sidebar: false);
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
  ///
  /// [runVariables] is the runner's iteration/extraction scope. Set
  /// [reportWarnings] to false while running a collection so the builder's
  /// unresolved-variable banner does not flicker for each request.
  Future<Map<String, dynamic>> buildSendDocument(
    ApiRequest draft,
    ApiCollection collection, {
    ApiEnvironment? environment,
    Map<String, String> runVariables = const {},
    bool reportWarnings = true,
  }) async {
    final env =
        environment ?? (activeEnvironmentId == null ? null : activeEnvironment);
    final (secrets, secretNames) = await _readSecrets(draft, environment: env);
    final scope = apiBuildVariableScope(
      request: draft,
      collection: collection,
      environment: env,
      globals: globals,
      runVariables: runVariables,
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
      final token = await oauth.obtainToken(effectiveAuth);
      oauthHeader = token.headerValue;
      await _persistOAuthToken(draft, collection, token);
    }
    var document = resolved.toSendJson(
      collection: collection,
      oauthToken: oauthHeader,
      resolvedAuth: effectiveAuth,
    );
    final sessionMessages = <String>[];
    if (effectiveAuth.type == ApiAuthType.session ||
        collection.auth.type == ApiAuthType.session) {
      document = await _applySessionAuth(
        document,
        collection,
        effectiveAuth,
        sessionMessages,
      );
    }
    if (resolved.spec.settings.attachLocalCookieJar) {
      document = await _attachLocalCookies(document);
    }
    final warnings = <String>[
      ...scope.warnings,
      if (draft.spec.body.hasInvalidGraphqlVariables)
        'GraphQL variables are not valid JSON; {} was sent.',
    ];
    _sessionSecrets.addAll(secrets.values);
    if (reportWarnings) {
      variableWarnings = warnings;
      sessionWarnings = [
        for (final message in sessionMessages) redactSecret(message),
      ];
      _notify(builder: true, response: false, sidebar: false);
    }
    return document;
  }

  /// Apply collection-session behaviour to a resolved request document.
  ///
  /// Only an applied session is active:
  /// - Body sessions inject `Authorization: Bearer ...` for allowed origins.
  /// - Cookie sessions allow the daemon cookie jar to send cookies.
  /// - Before Apply (or for body sessions / requests that disable session
  ///   auth), cookie-jar sending is suppressed while response `Set-Cookie`
  ///   values are still stored so a detected candidate can be applied later.
  /// - A manual Authorization header wins for body sessions.
  Future<Map<String, dynamic>> _applySessionAuth(
    Map<String, dynamic> document,
    ApiCollection collection,
    ApiAuth effectiveAuth,
    List<String> messages,
  ) async {
    final messagesFromStore = <String>[];
    final session = await sessionStore.load(
      collection.id,
      warnings: messagesFromStore,
    );
    messages.addAll(messagesFromStore);
    if (session != null) _rememberSessionSecret(session.token);
    final sessionEnabled = effectiveAuth.type == ApiAuthType.session;
    final allowJarCookies =
        sessionEnabled &&
        session != null &&
        session.kind == ApiSessionTokenKind.cookie;
    final rawSettings = document['settings'];
    if (rawSettings is Map) {
      document = {
        ...document,
        'settings': {...rawSettings, 'send_cookies': allowJarCookies},
      };
    }
    if (!sessionEnabled || session == null) return document;
    if (session.kind == ApiSessionTokenKind.cookie) return document;
    final token = normalizeApiBearerToken(session.token);
    if (token.isEmpty) {
      messages.add(
        'The active collection session has no usable token and was not sent.',
      );
      return document;
    }

    final url = document['url'];
    if (url is! String || !session.allowsUrl(url)) {
      final origin = url is String ? apiOriginOfUrl(url) : null;
      messages.add(
        origin == null
            ? 'Session token was not sent because the request URL has no '
                  'allowed HTTP(S) origin.'
            : 'Session token was not sent because $origin is not in the '
                  'session origin allow-list.',
      );
      return document;
    }
    final rawHeaders = document['headers'];
    if (rawHeaders is! List) return document;
    final headers = <dynamic>[];
    for (final header in rawHeaders) {
      headers.add(header);
      if (header is Map &&
          '${header['name']}'.trim().toLowerCase() == 'authorization') {
        // A manually supplied Authorization header takes precedence.
        return document;
      }
    }
    headers.add({'name': 'Authorization', 'value': 'Bearer $token'});
    return {...document, 'headers': headers};
  }

  void _rememberSessionSecret(String token) {
    if (token.isEmpty) return;
    _sessionSecrets.add(token);
    final normalized = normalizeApiBearerToken(token);
    if (normalized.isNotEmpty) _sessionSecrets.add(normalized);
  }

  /// Load the active session for [collection], or null when absent/expired.
  Future<ApiSession?> loadCollectionSession(
    ApiCollection collection, {
    List<String>? warnings,
  }) async {
    final session = await sessionStore.load(collection.id, warnings: warnings);
    if (session != null) _rememberSessionSecret(session.token);
    return session;
  }

  /// Save or replace the one active session for a collection.
  Future<bool> saveCollectionSession(
    ApiSession session, {
    List<String>? warnings,
  }) async {
    final saved = await sessionStore.save(session, warnings: warnings);
    if (saved) {
      _rememberSessionSecret(session.token);
      _notify(builder: false, response: false, sidebar: false);
    }
    return saved;
  }

  /// Remove a collection's session token and daemon cookie-jar context.
  Future<bool> clearCollectionSession(
    ApiCollection collection, {
    List<String>? warnings,
  }) async {
    final messages = warnings ?? <String>[];
    var ok = await sessionStore.clear(collection.id, warnings: messages);
    final client = _client;
    if (client != null && _connected) {
      try {
        await client.clearApiCookies(collection.id);
      } catch (error) {
        ok = false;
        messages.add(
          'Could not clear collection cookies: '
          '${redactSecret(_describe(error))}',
        );
      }
    }
    if (ok) _notify(builder: false, response: false, sidebar: false);
    return ok;
  }

  /// Persist the safe parts of a token response. A rotated refresh token goes
  /// back into the same auth document as the configured one; the short-lived
  /// access token stays in the provider cache and is never written to disk.
  Future<void> _persistOAuthToken(
    ApiRequest draft,
    ApiCollection collection,
    OAuth2Token token,
  ) async {
    final requestOwnsAuth = draft.auth.type == ApiAuthType.oauth2;
    final target = requestOwnsAuth ? draft.auth : collection.auth;
    if (target.type != ApiAuthType.oauth2) return;

    var changed = false;
    final rotated = token.refreshToken;
    if (rotated != null &&
        rotated.isNotEmpty &&
        target.oauthRefreshToken != rotated) {
      target.oauthRefreshToken = rotated;
      changed = true;
    }
    if (target.oauthLastRefreshAt != token.issuedAt) {
      target.oauthLastRefreshAt = token.issuedAt;
      changed = true;
    }
    if (target.oauthAccessTokenExpiresAt != token.expiresAt) {
      target.oauthAccessTokenExpiresAt = token.expiresAt;
      changed = true;
    }
    if (!changed) return;

    if (requestOwnsAuth) {
      _drafts[draft.id] = draft;
      final stored = collection.findRequest(draft.id);
      if (stored != null && !identical(stored, draft)) {
        stored.auth.oauthRefreshToken = target.oauthRefreshToken;
        stored.auth.oauthLastRefreshAt = target.oauthLastRefreshAt;
        stored.auth.oauthAccessTokenExpiresAt =
            target.oauthAccessTokenExpiresAt;
      }
    }

    _bumpDraftVersion(draft.id);
    _draftJsonCache.remove(draft.id);
    _invalidateStoredRequestCaches();
    if (!_savedJson.containsKey(collection.id)) {
      _notify(builder: true, response: false, sidebar: true);
      return;
    }
    await saveCollection(collection);
  }

  /// Add the local jar's active cookies to the outgoing document when the
  /// request opted in and has not supplied its own Cookie header.
  Future<Map<String, dynamic>> _attachLocalCookies(
    Map<String, dynamic> document,
  ) async {
    final target = document['url'];
    final host = target is String ? (Uri.tryParse(target)?.host ?? '') : '';
    if (host.isEmpty) return document;
    final headers = document['headers'];
    if (headers is! List) return document;
    final hasCookie = headers.any((header) {
      if (header is! Map) return false;
      return '${header['name']}'.trim().toLowerCase() == 'cookie';
    });
    if (hasCookie) return document;
    final cookies = await cookieJarStore.load();
    final value = cookieHeaderValue(activeJarCookies(cookies, host));
    if (value.isEmpty) return document;
    return {
      ...document,
      'headers': [
        ...headers,
        {'name': 'Cookie', 'value': value},
      ],
    };
  }

  Future<ApiResponseView> _sendOAuthDocument(String document) async {
    final client = _client;
    if (client == null || !_connected) {
      throw OAuth2Exception('Connect to the daemon to obtain a token.');
    }
    return ApiResponseView.fromProto(await client.sendApiRequest(document));
  }

  /// Run the standard introspection query through the saved request's URL,
  /// headers and auth, then return a compact schema for editor completion.
  Future<GraphqlSchema> fetchGraphqlSchema(
    ApiRequest draft,
    ApiCollection collection, {
    String? urlOverride,
  }) async {
    final client = _client;
    if (client == null || !_connected) {
      throw const GraphqlSchemaException(
        'Connect to the daemon before fetching a GraphQL schema.',
      );
    }
    final probe = draft.copy()
      ..spec.method = 'POST'
      ..spec.body = ApiBody(
        mode: ApiBodyMode.graphql,
        text: graphqlIntrospectionQuery,
        graphqlVariables: '{}',
      )
      ..tests = []
      ..extract = [];
    final override = urlOverride?.trim() ?? '';
    if (override.isNotEmpty) {
      probe.spec.url = override;
      probe.params = [];
    }
    if (probe.spec.url.trim().isEmpty) {
      throw const GraphqlSchemaException(
        'Enter a GraphQL endpoint URL before fetching a schema.',
      );
    }
    final document = jsonEncode(await buildSendDocument(probe, collection));
    final result = await client.sendApiRequest(document);
    if (result.error.isNotEmpty) {
      throw GraphqlSchemaException(result.error);
    }
    if (result.status < 200 || result.status >= 300) {
      throw GraphqlSchemaException(
        'Introspection returned HTTP ${result.status}.',
      );
    }
    Object? decoded;
    try {
      decoded = jsonDecode(utf8.decode(result.body));
    } on Object {
      throw const GraphqlSchemaException(
        'Introspection returned a non-JSON response.',
      );
    }
    try {
      return GraphqlSchema.fromIntrospection(decoded);
    } on GraphqlSchemaException catch (error) {
      final errors = decoded is Map ? decoded['errors'] : null;
      if (errors is List && errors.isNotEmpty) {
        final first = errors.first;
        final message = first is Map && first['message'] is String
            ? first['message'] as String
            : '$first';
        if (message.trim().isNotEmpty) {
          throw GraphqlSchemaException(
            'Introspection returned GraphQL errors: ${message.trim()}',
          );
        }
      }
      throw GraphqlSchemaException(error.message);
    }
  }

  /// Validate multipart rows and GraphQL text before a send so missing files
  /// and malformed documents are clear errors instead of daemon failures.
  String? validateForSend(ApiRequest draft) {
    final body = draft.spec.body;
    if (body.mode == ApiBodyMode.multipart) {
      final enabled = body.multipart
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
    if (draft.isGraphqlRequest) {
      if (body.hasInvalidGraphqlVariables) {
        return 'GraphQL variables are not valid JSON.';
      }
      if (body.text.trim().isEmpty) {
        if (!body.usesPersistedQuery) return 'GraphQL query is empty.';
        return null;
      }
      final operationName = body.effectiveOperationName;
      final validation = validateGraphqlQuery(
        query: body.text,
        operationName: operationName.isEmpty ? null : operationName,
        schema: null,
      );
      if (validation.hasErrors) {
        return validation.firstError?.message ??
            validation.findings.first.message;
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
      _notify(builder: true, response: false, sidebar: true);
      return;
    }
    if (_loaded && !force) return;
    loadingCollections = true;
    collectionsError = null;
    _notify(builder: true, response: false, sidebar: true);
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
      _collectionVersion++;
      _previewRevision++;
      _invalidateStoredRequestCaches();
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
      _lastPreviewRequestFingerprint = '';
      _previewRevision++;
      return;
    }
    if (!collections.any(
      (collection) => collection.id == selectedCollectionId,
    )) {
      selectedCollectionId = collections.first.id;
      selectedRequestId = null;
      selectedFolderId = null;
      _lastPreviewRequestFingerprint = '';
      _previewRevision++;
      return;
    }
    final collection = selectedCollection;
    if (collection == null) return;
    if (selectedRequestId != null &&
        collection.findRequest(selectedRequestId!) == null) {
      selectedRequestId = null;
      _lastPreviewRequestFingerprint = '';
      _previewRevision++;
    }
    if (selectedFolderId != null &&
        collection.findItem(selectedFolderId!)?.isFolder != true) {
      selectedFolderId = null;
    }
  }

  void selectCollection(ApiCollection collection) {
    if (selectedCollectionId != collection.id) {
      runTargetFolderId = null;
      runError = null;
    }
    selectedCollectionId = collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    _lastPreviewRequestFingerprint = '';
    _previewRevision++;
    _notify();
  }

  void selectFolder(ApiFolder folder) {
    selectedCollectionId = selectedCollection?.id ?? selectedCollectionId;
    selectedFolderId = folder.id;
    selectedRequestId = null;
    _lastPreviewRequestFingerprint = '';
    _previewRevision++;
    _notify();
  }

  void selectRequest(ApiRequest request) {
    final collection = selectedCollection;
    selectedCollectionId = collection?.id ?? selectedCollectionId;
    selectedRequestId = request.id;
    selectedFolderId = collection?.parentFolder(request.id)?.id;
    _lastPreviewRequestFingerprint = _apiVariablesFingerprint(
      _drafts[request.id]?.variables ?? request.variables,
    );
    _previewRevision++;
    _notify();
  }

  /// Add an imported collection as a new server-side document.
  Future<bool> saveImportedCollection(ApiCollection collection) async {
    collection.id = '';
    collections = [...collections, collection];
    _collectionVersion++;
    _previewRevision++;
    _invalidateStoredRequestCaches();
    selectedCollectionId = collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    _savedJson.remove(collection.id);
    _notify();
    if (!connected) {
      importWarnings = [
        'Offline: the imported collection is local until the daemon reconnects.',
      ];
      return false;
    }
    return saveCollection(collection);
  }

  /// Save an OpenAPI import and materialise its declared server variables.
  ///
  /// Server variables (always including `baseUrl`) are added to an environment
  /// named after the collection, which becomes active and stays selected
  /// across restarts. Existing environment keys keep their current values so
  /// re-imports do not discard edits. Matching collection-scoped variables
  /// are removed from the saved collection, and an unchanged global duplicate
  /// created by older builds (same default value) is removed as well.
  Future<void> saveImportedOpenApi(OpenApiImportResult result) async {
    final collection = result.collection;
    final imported = [
      for (final variable in result.variables)
        if (variable.key.trim().isNotEmpty) variable,
    ];
    if (imported.isNotEmpty) {
      final importedKeys = {
        for (final variable in imported) variable.key.trim(),
      };
      collection.variables.removeWhere(
        (variable) => importedKeys.contains(variable.key.trim()),
      );
    }
    await saveImportedCollection(collection);
    if (imported.isEmpty) return;

    final baseName = collection.name.trim().isEmpty
        ? 'OpenAPI environment'
        : collection.name.trim();
    ApiEnvironment? environment;
    for (final candidate in environments) {
      if (candidate.name.toLowerCase() == baseName.toLowerCase()) {
        environment = candidate;
        break;
      }
    }
    environment ??= ApiEnvironment(name: baseName);
    for (final variable in imported) {
      final key = variable.key.trim();
      if (environment.variables.any((row) => row.key.trim() == key)) continue;
      environment.variables.add(variable.copy());
    }
    activeEnvironmentId = environment.id;
    _persistActiveEnvironment(environment.id);
    await saveEnvironment(environment);

    // Remove global copies left by previous builds: either a matching id from
    // an environment row or the imported default value. Globals with a
    // user-customised id and value are kept untouched.
    final defaults = {
      for (final variable in imported) variable.key.trim(): variable.value,
    };
    final environmentIds = {
      for (final variable in environment.variables)
        '${variable.key.trim()}\u0000${variable.id}',
    };
    final globalsNext = globals.copy();
    final before = globalsNext.variables.length;
    globalsNext.variables.removeWhere((row) {
      final key = row.key.trim();
      if (!defaults.containsKey(key)) return false;
      return row.value == defaults[key] ||
          environmentIds.contains('$key\u0000${row.id}');
    });
    if (globalsNext.variables.length != before) {
      await saveGlobals(globalsNext);
    }
  }

  // -------------------------------------------------------------------------
  // Team bundles

  /// Build the encrypted envelope for every collection, or for one selected
  /// collection, without writing it anywhere. Used by both the Downloads
  /// export and the explicit relay upload.
  ///
  /// Only local collection storage is read: secret variable values are already
  /// empty in [ApiCollection.toJson], and the bundle never touches Keychain.
  Future<String> buildTeamBundleEnvelope({
    required String passphrase,
    String? collectionId,
    String? appVersion,
  }) async {
    final selected = collectionId == null
        ? collections
        : collections.where((item) => item.id == collectionId).toList();
    if (selected.isEmpty) {
      throw const TeamBundleException(
        'There are no collections to export from this workspace.',
      );
    }
    return createTeamBundleEnvelope(
      collections: selected,
      appVersion: appVersion ?? htkAppVersion,
      passphrase: passphrase,
      iterations: teamBundleWorkFactor,
    );
  }

  /// Build an encrypted team bundle from every collection, or from one
  /// selected collection, and write it to Downloads (or the injected writer).
  Future<String> exportTeamBundle({
    required String passphrase,
    String? collectionId,
    String? appVersion,
  }) async {
    final envelope = await buildTeamBundleEnvelope(
      passphrase: passphrase,
      collectionId: collectionId,
      appVersion: appVersion,
    );
    final fileName = teamBundleFileName(DateTime.now());
    final writer = teamBundleFileWriter;
    final path = writer != null
        ? await writer(fileName, envelope)
        : _writeTeamBundleFile(fileName, envelope);
    lastTeamBundlePath = path;
    _notify(builder: false, response: false, sidebar: false);
    return path;
  }

  /// Read a pasted envelope or a path, decrypt it and return the previewable
  /// payload. The caller can pass the same object to [importTeamBundle].
  Future<TeamBundlePayload> previewTeamBundle({
    required String source,
    required String passphrase,
  }) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const TeamBundleException(
        'Paste a team bundle or enter a path to one.',
      );
    }
    var document = trimmed;
    if (!trimmed.startsWith('{')) {
      try {
        document = File(trimmed).readAsStringSync();
      } on FileSystemException catch (error) {
        throw TeamBundleException(
          'Could not read the team bundle at "$trimmed": '
          '${error.osError?.message ?? error.message}',
        );
      }
    }
    return decryptTeamBundleEnvelope(document, passphrase: passphrase);
  }

  /// Merge a decrypted payload into the workspace.
  ///
  /// Every collection document is parsed with the normal tolerant reader, so
  /// comments, settings, auth and metadata survive. If an incoming collection
  /// id already exists it is replaced with a fresh local id; the original
  /// collection is never overwritten. Imports use [saveCollection], the same
  /// path as Postman/OpenAPI/.http imports and manual saves.
  Future<TeamBundleImportSummary> importTeamBundle(
    TeamBundlePayload payload,
  ) async {
    final warnings = <String>[];
    final existingIds = {for (final item in collections) item.id};
    final imported = <ApiCollection>[];
    var renamed = 0;

    for (final document in payload.collections) {
      if (document.isEmpty ||
          (!document.containsKey('name') && !document.containsKey('items'))) {
        warnings.add('Skipped a collection document without a name or items.');
        continue;
      }
      final parseWarnings = <String>[];
      final collection = ApiCollection.fromJson(
        document,
        warnings: parseWarnings,
      );
      final label = collection.name.trim().isEmpty
          ? 'Untitled collection'
          : collection.name.trim();
      for (final warning in parseWarnings) {
        warnings.add('$label: $warning');
      }
      if (collection.id.isEmpty) {
        collection.id = apiNewId('col');
      } else if (existingIds.contains(collection.id)) {
        collection.id = apiNewId('col');
        renamed++;
      }
      existingIds.add(collection.id);
      imported.add(collection);
    }

    if (imported.isEmpty) {
      throw const TeamBundleException(
        'The team bundle contains no valid collections.',
      );
    }

    collections = [...collections, ...imported];
    _collectionVersion++;
    _previewRevision++;
    for (final collection in imported) {
      _savedJson.remove(collection.id);
    }
    selectedCollectionId = imported.first.id;
    selectedRequestId = null;
    selectedFolderId = null;
    _invalidateStoredRequestCaches();
    _notify();

    if (!connected) {
      warnings.add(
        'Offline: imported collections are local until the daemon reconnects.',
      );
    } else {
      for (final collection in imported) {
        final saved = await saveCollection(collection);
        if (!saved) {
          warnings.add(
            'Could not save "${collection.name}": '
            '${collectionsError ?? 'unknown error'}.',
          );
        }
      }
    }

    importWarnings = warnings;
    _notify(builder: false, response: false, sidebar: true);
    return TeamBundleImportSummary(
      added: imported.length,
      renamed: renamed,
      collectionNames: [for (final item in imported) item.name],
      warnings: List.unmodifiable(warnings),
    );
  }

  String _writeTeamBundleFile(String fileName, String contents) {
    final directory = downloadDirectory ?? _defaultDownloadDirectory();
    final separator = Platform.pathSeparator;
    var path = '$directory$separator$fileName';
    if (!fileName.endsWith('.$teamBundleFileExtension')) {
      path = '$directory$separator$fileName.$teamBundleFileExtension';
    }
    var suffix = 0;
    final base = path;
    while (File(path).existsSync()) {
      suffix++;
      path = base.replaceFirst(
        '.$teamBundleFileExtension',
        '-$suffix.$teamBundleFileExtension',
      );
    }
    final file = File(path);
    file.parent.createSync(recursive: true);
    file.writeAsStringSync(contents, flush: true);
    return path;
  }

  Future<ApiCollection> createCollection(String name) async {
    final collection = ApiCollection(
      name: name.trim().isEmpty ? 'New collection' : name.trim(),
    );
    // Empty id means "create"; the daemon assigns `col_...` and returns it.
    // A locally generated id would be rejected as an unknown collection.
    collection.id = '';
    collections = [...collections, collection];
    _collectionVersion++;
    _previewRevision++;
    _invalidateStoredRequestCaches();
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
    _collectionVersion++;
    _previewRevision++;
    try {
      // Unsaved collections (and legacy drafts with a generated id) must be
      // sent with an empty id so the daemon creates them instead of returning
      // NOT_FOUND for an id it has never seen.
      final creating =
          collection.id.isEmpty || !_savedJson.containsKey(collection.id);
      final saved = await client.saveApiCollection(
        ApiCollectionDocument(
          id: creating ? '' : collection.id,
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
      _invalidateStoredRequestCaches();
      _replaceCollection(collection);
      _notify(builder: true, response: false, sidebar: true);
      return true;
    } catch (error) {
      collectionsError = _describe(error);
      _notify(builder: true, response: false, sidebar: true);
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
    _collectionVersion++;
    _previewRevision++;
    _notify(builder: true, response: false, sidebar: true);
    await saveCollection(collection);
  }

  Future<void> deleteCollection(ApiCollection collection) async {
    final client = _client;
    if (client != null && _connected) {
      try {
        await client.deleteApiCollection(collection.id);
      } catch (error) {
        collectionsError = _describe(error);
        _notify(builder: false, response: false, sidebar: true);
        return;
      }
    }
    try {
      await sessionStore.clear(collection.id);
    } catch (_) {
      // Best effort: deleting the collection must still proceed if secure
      // storage cleanup is unavailable.
    }
    collections = collections
        .where((item) => item.id != collection.id)
        .toList();
    _collectionVersion++;
    _previewRevision++;
    _savedJson.remove(collection.id);
    for (final request in collection.requests) {
      _drafts.remove(request.id);
      _draftVersions.remove(request.id);
      _draftJsonCache.remove(request.id);
    }
    _invalidateStoredRequestCaches();
    _reconcileSelection();
    _notify();
  }

  Future<ApiRequest> addRequest({String? name, ApiRequestSpec? spec}) async {
    final collection = selectedCollection;
    if (collection == null) {
      final created = await createCollection('New collection');
      return addRequestTo(created, name: name, folderId: null, spec: spec);
    }
    return addRequestTo(
      collection,
      name: name,
      folderId: selectedFolderId,
      spec: spec,
    );
  }

  Future<ApiRequest> addRequestTo(
    ApiCollection collection, {
    String? name,
    String? folderId,
    ApiRequestSpec? spec,
  }) async {
    final request = ApiRequest(name: name ?? 'New request', spec: spec);
    collection.addItem(request, folderId: folderId);
    _drafts[request.id] = request.copy();
    _collectionVersion++;
    _previewRevision++;
    _invalidateStoredRequestCaches();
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
    _collectionVersion++;
    _previewRevision++;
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
      if (draft != null) {
        draft.name = trimmed;
        _bumpDraftVersion(draft.id);
        _draftJsonCache.remove(draft.id);
      }
      _invalidateStoredRequestCaches();
    } else if (item is ApiFolder) {
      item.name = trimmed;
    }
    _collectionVersion++;
    _previewRevision++;
    _notify(builder: true, response: false, sidebar: true);
    await saveCollection(collection);
  }

  Future<void> deleteItem(ApiItem item) async {
    final collection = selectedCollection;
    if (collection == null) return;
    collection.removeItem(item.id);
    _drafts.remove(item.id);
    _draftVersions.remove(item.id);
    _draftJsonCache.remove(item.id);
    _invalidateStoredRequestCaches();
    _collectionVersion++;
    _previewRevision++;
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
    final sidebarChanged = _recordDraftMutation(draft);
    _notify(builder: true, response: false, sidebar: sidebarChanged);
  }

  /// Tests are part of the draft; changing them invalidates prior results.
  void updateTests(ApiRequest draft, List<ApiAssertion> tests) {
    draft.tests = tests;
    final sidebarChanged = _recordDraftMutation(draft);
    testResults = const [];
    _notify(builder: true, response: false, sidebar: sidebarChanged);
  }

  /// Extract rules are part of the draft too.
  void updateExtractions(ApiRequest draft, List<ApiExtraction> extractions) {
    draft.extract = extractions;
    final sidebarChanged = _recordDraftMutation(draft);
    extractionResults = const [];
    _notify(builder: true, response: false, sidebar: sidebarChanged);
  }

  static String _dirtyKey(ApiCollection collection, String requestId) =>
      '${collection.id}\u0000$requestId';

  void _bumpDraftVersion(String draftId) {
    _draftVersions[draftId] = (_draftVersions[draftId] ?? 0) + 1;
  }

  void _invalidateStoredRequestCaches() {
    _storedRequestJson.clear();
    _dirtyCache.clear();
  }

  /// Record a draft mutated in place and report whether its dirty state
  /// changed (the only draft edit the collection tree needs to repaint for).
  bool _recordDraftMutation(ApiRequest draft) {
    final collection = selectedCollection;
    final key = collection == null ? null : _dirtyKey(collection, draft.id);
    final previous = key == null ? null : _dirtyCache[key]?.dirty;
    _drafts[draft.id] = draft;
    _bumpDraftVersion(draft.id);
    _draftJsonCache.remove(draft.id);
    if (draft.id == selectedRequestId) {
      final fingerprint = _apiVariablesFingerprint(draft.variables);
      if (fingerprint != _lastPreviewRequestFingerprint) {
        _lastPreviewRequestFingerprint = fingerprint;
        _previewRevision++;
      }
    }
    final nowDirty =
        collection == null || collection.findRequest(draft.id) == null
        ? true
        : isRequestDirty(draft);
    return previous != nowDirty;
  }

  bool isRequestDirty(ApiRequest draft) {
    final collection = selectedCollection;
    final stored = collection?.findRequest(draft.id);
    if (stored == null) return true;
    final key = _dirtyKey(collection!, draft.id);
    final version = _draftVersions[draft.id] ?? 0;
    final cached = _dirtyCache[key];
    if (cached != null &&
        cached.version == version &&
        identical(cached.draft, draft)) {
      return cached.dirty;
    }
    final storedJson = _storedRequestJson.putIfAbsent(
      key,
      () => jsonEncode(stored.toJson()),
    );
    final draftJsonEntry = _draftJsonCache[draft.id];
    final String draftJson;
    if (draftJsonEntry != null &&
        draftJsonEntry.version == version &&
        identical(draftJsonEntry.draft, draft)) {
      draftJson = draftJsonEntry.json;
    } else {
      draftJson = jsonEncode(draft.toJson());
      _draftJsonCache[draft.id] = (
        version: version,
        draft: draft,
        json: draftJson,
      );
    }
    final dirty = storedJson != draftJson;
    _dirtyCache[key] = (version: version, draft: draft, dirty: dirty);
    return dirty;
  }

  bool isCollectionDirty(ApiCollection collection) =>
      _savedJson[collection.id] != collection.toJsonString();

  Future<bool> saveRequest(ApiRequest draft) async {
    final collection = selectedCollection;
    if (collection == null) return false;
    final parent = collection.parentFolder(draft.id);
    final saved = draft.copy();
    collection.upsertRequest(saved, folderId: parent?.id ?? selectedFolderId);
    final nextDraft = draft.copy();
    _drafts[draft.id] = nextDraft;
    _collectionVersion++;
    _previewRevision++;
    _bumpDraftVersion(draft.id);
    _invalidateStoredRequestCaches();
    final json = jsonEncode(nextDraft.toJson());
    final version = _draftVersions[draft.id]!;
    final key = _dirtyKey(collection, draft.id);
    _draftJsonCache[draft.id] = (
      version: version,
      draft: nextDraft,
      json: json,
    );
    _storedRequestJson[key] = jsonEncode(saved.toJson());
    _dirtyCache[key] = (version: version, draft: nextDraft, dirty: false);
    _notify(builder: true, response: false, sidebar: true);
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
    _collectionVersion++;
    _previewRevision++;
    _draftJsonCache.remove(draft.id);
    _invalidateStoredRequestCaches();
    selectedRequestId = draft.id;
    selectedFolderId = null;
    _notify();
    return draft;
  }

  bool reopenHistory(ApiHistoryEntry entry) {
    final request = entry.toRequest();
    if (request == null) {
      historyError = 'This history entry has an unreadable request document.';
      _notify(builder: false, response: false, sidebar: true);
      return false;
    }
    request.name = entry.label.isEmpty ? 'History request' : entry.label;
    unawaited(openDraft(request, collectionName: 'History'));
    return true;
  }

  // -------------------------------------------------------------------------
  // Send
  // -------------------------------------------------------------------------

  /// Send one request.
  ///
  /// [beforeSend] receives the exact parsed RequestSpec that would be sent and
  /// returns the document to send instead. [afterResponse] receives the decoded
  /// daemon response before assertions, extraction and display; its return
  /// value is what the UI records in [response] and evaluates.
  ///
  /// History is written by the daemon from the wire request and the real
  /// response. A request transform is therefore the document recorded in
  /// history, while a response transform only affects the local result shown
  /// and evaluated by this app.
  Future<void> send(
    ApiRequest draft,
    ApiCollection collection, {
    Future<Map<String, dynamic>> Function(Map<String, dynamic> document)?
    beforeSend,
    Future<ApiResponseView> Function(ApiResponseView response)? afterResponse,
  }) async {
    final client = _client;
    if (client == null || !_connected) {
      sendError = 'Connect to the daemon to send requests.';
      _notify(builder: false, response: true, sidebar: false);
      return;
    }
    final validationError = validateForSend(draft);
    if (validationError != null) {
      sendError = validationError;
      _notify(builder: false, response: true, sidebar: false);
      return;
    }
    sending = true;
    sendError = null;
    response = null;
    testResults = const [];
    extractionResults = const [];
    variableWarnings = const [];
    sessionWarnings = const [];
    _notify(builder: true, response: true, sidebar: false);
    try {
      var document = await buildSendDocument(draft, collection);
      if (beforeSend != null) document = await beforeSend(document);
      final result = await client.sendApiRequest(jsonEncode(document));
      var nextResponse = ApiResponseView.fromProto(result);
      if (afterResponse != null) {
        nextResponse = await afterResponse(nextResponse);
      }
      response = nextResponse;
      final contentType = response!.headerValue('content-type');
      testResults = evaluateApiAssertions(
        draft.tests,
        status: response!.status,
        durationMs: response!.durationMs,
        headers: response!.headers,
        body: response!.body,
        contentType: contentType,
      );
      extractionResults = evaluateApiExtractions(
        draft.extract,
        status: response!.status,
        headers: response!.headers,
        body: response!.body,
        contentType: contentType,
      );
    } catch (error) {
      sendError = redactSecret(_describe(error));
    } finally {
      sending = false;
      _notify(builder: true, response: true, sidebar: false);
    }
    if (response != null) {
      await loadHistory();
    }
  }

  // -------------------------------------------------------------------------
  // Collection runner
  // -------------------------------------------------------------------------

  /// Choose the run target inside the selected collection (null = whole
  /// collection). The target is in-memory only and never saved.
  void selectRunTarget(String? folderId) {
    runTargetFolderId = folderId;
    runError = null;
    _notify(builder: false, response: false, sidebar: true);
  }

  void setRunIterations(int iterations) {
    runIterations = iterations.clamp(1, 1000);
    runError = null;
    _notify(builder: false, response: false, sidebar: true);
  }

  void setRunStopOnFailure(bool value) {
    runStopOnFailure = value;
    _notify(builder: false, response: false, sidebar: true);
  }

  /// Set and immediately validate the optional data file so errors appear
  /// before Run is pressed.
  void setRunDataPath(String path) {
    runDataPath = path;
    runError = null;
    _validateRunData();
    _notify(builder: false, response: false, sidebar: true);
  }

  ApiRunData? _validateRunData() {
    final path = runDataPath.trim();
    if (path.isEmpty) {
      runDataPreview = null;
      runDataError = null;
      return null;
    }
    try {
      final content = File(path).readAsStringSync();
      final data = parseApiRunData(content, fileName: path);
      runDataPreview = data;
      runDataError = null;
      return data;
    } on ApiRunDataException catch (error) {
      runDataPreview = null;
      runDataError = error.message;
      return null;
    } catch (error) {
      runDataPreview = null;
      runDataError = 'Could not read data file: ${_describe(error)}';
      return null;
    }
  }

  /// Requests in saved tree order for the current target. Folders contribute
  /// their requests recursively; drafts are ignored so a run never mutates or
  /// depends on unsaved edits.
  List<({ApiRequest request, String folderPath})> runRequests(
    ApiCollection collection,
    String? folderId,
  ) {
    final folder = folderId == null ? null : collection.findItem(folderId);
    final nodes = folder is ApiFolder ? folder.items : collection.items;
    final requests = <({ApiRequest request, String folderPath})>[];
    void walk(List<ApiItem> items, List<String> path) {
      for (final item in items) {
        if (item is ApiFolder) {
          walk(item.items, [...path, item.name]);
        } else if (item is ApiRequest) {
          requests.add((request: item, folderPath: path.join(' / ')));
        }
      }
    }

    walk(nodes, [if (folder is ApiFolder) folder.name]);
    return requests;
  }

  /// Start a run. Does nothing (and reports inline) when another run is still
  /// active, the page is offline or the configuration/data file is invalid.
  Future<void> startRun() async {
    if (_runActive) return;
    runError = null;
    final collection = selectedCollection;
    if (collection == null) {
      runError = 'Select a collection before running.';
      _notify(builder: false, response: false, sidebar: true);
      return;
    }
    final client = _client;
    if (client == null || !_connected) {
      runError = 'Connect to the daemon to run collections.';
      _notify(builder: false, response: false, sidebar: true);
      return;
    }
    final folderId = runTargetFolderId;
    final folder = folderId == null ? null : collection.findItem(folderId);
    if (folderId != null && folder is! ApiFolder) {
      runError = 'The selected folder no longer exists.';
      _notify(builder: false, response: false, sidebar: true);
      return;
    }
    final requests = runRequests(collection, folderId);
    if (requests.isEmpty) {
      runError = 'This target has no requests to run.';
      _notify(builder: false, response: false, sidebar: true);
      return;
    }

    final data = _validateRunData();
    if (runDataError != null) {
      _notify(builder: false, response: false, sidebar: true);
      return;
    }
    final iterations = data == null
        ? runIterations.clamp(1, 1000)
        : data.rows.length;
    if (iterations <= 0) {
      runError = 'Add at least one data row or iteration.';
      _notify(builder: false, response: false, sidebar: true);
      return;
    }
    if (iterations > 1000) {
      runError = 'A run is capped at 1000 iterations.';
      _notify(builder: false, response: false, sidebar: true);
      return;
    }

    final rowsPerIteration = requests.length;
    final next = ApiCollectionRun(
      collectionId: collection.id,
      collectionName: collection.name,
      folderId: folderId,
      folderName: folder is ApiFolder ? folder.name : null,
      requestCount: rowsPerIteration,
      iterations: iterations,
      dataFileName: _baseName(runDataPath),
      startedAt: DateTime.now(),
      expectedRows: rowsPerIteration * iterations,
    );
    run = next;
    _runActive = true;
    _stopRunRequested = false;
    _notify(builder: false, response: false, sidebar: true);

    final iterationRows =
        data?.rows ??
        List<Map<String, String>>.generate(
          iterations,
          (_) => const <String, String>{},
        );

    try {
      outer:
      for (var iteration = 0; iteration < iterationRows.length; iteration++) {
        if (_stopRunRequested) {
          next.stopped = true;
          break;
        }
        // Extracted values are scoped to one iteration and shadow data-file
        // values for later requests in that same iteration.
        final runVariables = <String, String>{...iterationRows[iteration]};
        for (final entry in requests) {
          if (_stopRunRequested) {
            next.stopped = true;
            break outer;
          }
          final row = ApiRunRow(
            iteration: iteration + 1,
            requestId: entry.request.id,
            name: entry.request.name,
            method: entry.request.spec.method,
            url: entry.request.spec.url,
            folderPath: entry.folderPath,
            totalAssertions: entry.request.tests.where((t) => t.enabled).length,
            totalExtractions: entry.request.extract.length,
          );
          next.rows.add(row);
          _notify(builder: false, response: false, sidebar: true);
          await _runRequest(
            row,
            entry.request,
            collection,
            runVariables,
            client,
          );
          if (runStopOnFailure && row.failed) {
            next.stopped = true;
            break outer;
          }
        }
      }
    } finally {
      next.finishedAt = DateTime.now();
      next.finished = true;
      runError = null;
      try {
        await exportRunReport();
      } catch (error) {
        next.reportError = redactSecret(_describe(error));
      } finally {
        _runActive = false;
        _stopRunRequested = false;
        _notify(builder: false, response: false, sidebar: true);
      }
    }
  }

  /// Ask the runner to stop after the in-flight request completes.
  void stopRun() {
    if (!_runActive) return;
    _stopRunRequested = true;
    _notify(builder: false, response: false, sidebar: true);
  }

  Future<void> _runRequest(
    ApiRunRow row,
    ApiRequest stored,
    ApiCollection collection,
    Map<String, String> runVariables,
    CaptureClient client,
  ) async {
    final started = DateTime.now();
    try {
      final request = stored.copy();
      final validationError = validateForSend(request);
      if (validationError != null) {
        row.error = validationError;
        return;
      }
      final document = jsonEncode(
        await buildSendDocument(
          request,
          collection,
          runVariables: runVariables,
          reportWarnings: false,
        ),
      );
      final response = ApiResponseView.fromProto(
        await client.sendApiRequest(document),
      );
      row.status = response.status;
      row.durationMs = response.durationMs > 0
          ? response.durationMs
          : DateTime.now().difference(started).inMilliseconds;
      row.error = redactSecret(response.error);
      final contentType = response.headerValue('content-type');
      row.assertions = evaluateApiAssertions(
        request.tests,
        status: response.status,
        durationMs: row.durationMs,
        headers: response.headers,
        body: response.body,
        contentType: contentType,
      );
      row.extractions = evaluateApiExtractions(
        request.extract,
        status: response.status,
        headers: response.headers,
        body: response.body,
        contentType: contentType,
      );
      if (response.error.isEmpty) {
        final extracted = <String, String>{};
        final missing = <String>[];
        for (final result in row.extractions) {
          if (result.found && result.error.isEmpty) {
            extracted[result.name] = result.value;
            // Later requests in this iteration see the chained value. It
            // shadows iteration/environment/collection/globals, never the
            // request's own variables.
            runVariables[result.name] = result.value;
          } else {
            missing.add(result.name);
          }
        }
        row.extracted = extracted;
        row.missingVariables = missing;
      }
    } catch (error) {
      row.error = redactSecret(_describe(error));
      row.durationMs = row.durationMs > 0
          ? row.durationMs
          : DateTime.now().difference(started).inMilliseconds;
    } finally {
      row.done = true;
      _notify(builder: false, response: false, sidebar: true);
    }
  }

  /// Write the last run as `htk-run-<collection>-<UTC stamp>.json` in the
  /// download directory. Only this file persists; the run itself lives in
  /// memory. Runs never overwrite each other: an existing timestamp gets a
  /// `-1`, `-2`, … suffix.
  Future<String> exportRunReport({
    ApiRunReportFormat format = ApiRunReportFormat.json,
  }) async {
    final current = run;
    if (current == null) {
      throw StateError('Run a collection before exporting a report.');
    }
    final directory = downloadDirectory ?? _defaultDownloadDirectory();
    final separator = Platform.pathSeparator;
    final existing = current.reportPath;
    String path;
    if (format == ApiRunReportFormat.json &&
        existing != null &&
        File(existing).existsSync()) {
      path = existing;
    } else {
      final base =
          '$directory$separator'
          '${apiRunReportFileName(current.collectionName, startedAt: current.startedAt, format: format)}';
      path = base;
      var suffix = 0;
      while (File(path).existsSync()) {
        suffix++;
        path = base.replaceFirst(
          RegExp(r'\.' + format.extension + r'$'),
          '-$suffix.${format.extension}',
        );
      }
    }
    final file = File(path);
    file.parent.createSync(recursive: true);
    final content = switch (format) {
      ApiRunReportFormat.json => const JsonEncoder.withIndent(
        '  ',
      ).convert(current.toJson(secrets: _sessionSecrets)),
      ApiRunReportFormat.junit => current.toJUnitXml(secrets: _sessionSecrets),
      ApiRunReportFormat.sarif => current.toSarif(secrets: _sessionSecrets),
    };
    file.writeAsStringSync(content, flush: true);
    current.reportPath = path;
    current.reportError = null;
    _notify(builder: false, response: false, sidebar: true);
    return path;
  }

  static String? _baseName(String path) {
    final trimmed = path.trim();
    if (trimmed.isEmpty) return null;
    final segments = trimmed.split(Platform.pathSeparator);
    return segments.isEmpty ? trimmed : segments.last;
  }

  // -------------------------------------------------------------------------
  // History
  // -------------------------------------------------------------------------

  Future<void> loadHistory({bool append = false, int limit = 50}) async {
    final client = _client;
    if (client == null || !_connected) {
      history = const [];
      historyTotal = 0;
      _notify(builder: false, response: false, sidebar: true);
      return;
    }
    if (historyLoading) return;
    historyLoading = true;
    historyError = null;
    _notify(builder: false, response: false, sidebar: true);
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
      _notify(builder: false, response: false, sidebar: true);
    }
  }

  Future<void> clearHistory() async {
    final client = _client;
    if (client == null || !_connected) {
      historyError = 'Connect to the daemon to clear history.';
      _notify(builder: false, response: false, sidebar: true);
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
    _notify(builder: false, response: false, sidebar: true);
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
    _collectionVersion++;
    _previewRevision++;
    _invalidateStoredRequestCaches();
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

  /// Import a JetBrains/VS Code `.http` file from pasted text or a path.
  ///
  /// The parsed requests become a new collection, matching the Postman and
  /// OpenAPI import paths. Response-handler/script blocks are ignored and any
  /// unsupported directive is reported through [importWarnings].
  Future<List<String>> importHttpRequests(String source, {String? name}) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException(
        'Paste a .http request file or enter a path to one.',
      );
    }
    final isDocument = looksLikeHttpFileDocument(trimmed);
    final document = isDocument ? source : File(trimmed).readAsStringSync();
    final result = parseHttpFile(
      document,
      fallbackName: _httpImportCollectionName(
        trimmed,
        isDocument: isDocument,
        name: name,
      ),
    );
    collections = [...collections, result.collection];
    _collectionVersion++;
    _previewRevision++;
    _invalidateStoredRequestCaches();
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
      _notify(builder: false, response: false, sidebar: true);
    }
    return importWarnings;
  }

  static String _httpImportCollectionName(
    String source, {
    required bool isDocument,
    String? name,
  }) {
    if (name?.trim().isNotEmpty == true) return name!.trim();
    if (!isDocument) {
      final fileName = source.split(Platform.pathSeparator).last;
      if (fileName.toLowerCase().endsWith('.http')) {
        final stem = fileName.substring(0, fileName.length - 5).trim();
        if (stem.isNotEmpty) return stem;
      }
      if (fileName.trim().isNotEmpty) return fileName.trim();
    }
    return defaultHttpFileCollectionName;
  }

  /// Import an Insomnia v4 JSON export from pasted text or a path.
  ///
  /// Folders, requests, environment variables and common auth/body shapes are
  /// mapped onto a collection. Unsupported resources and fields are returned
  /// through [importWarnings] instead of failing the import.
  Future<List<String>> importInsomnia(String source, {String? name}) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('Paste an Insomnia export or a path.');
    }
    final document = looksLikeInsomniaExport(trimmed)
        ? source
        : File(trimmed).readAsStringSync();
    final result = importInsomniaExport(
      document,
      fallbackName: name?.trim().isNotEmpty == true
          ? name!.trim()
          : defaultInsomniaCollectionName,
    );
    if (name?.trim().isNotEmpty == true) result.collection.name = name!.trim();
    collections = [...collections, result.collection];
    _collectionVersion++;
    _previewRevision++;
    _invalidateStoredRequestCaches();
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
      _notify(builder: false, response: false, sidebar: true);
    }
    return importWarnings;
  }

  /// Import one or more cURL commands from pasted text or a shell file path.
  Future<List<String>> importCurl(String source, {String? name}) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('Paste a cURL command or a path to one.');
    }
    final isDocument = looksLikeCurlDocument(trimmed);
    final document = isDocument ? source : _readImportFile(trimmed);
    final result = importCurlCommands(
      document,
      fallbackName: _importCollectionName(
        trimmed,
        isDocument: isDocument,
        name: name,
        fallbackName: defaultCurlCollectionName,
        extensions: const ['sh', 'curl', 'txt'],
      ),
    );
    final override = name?.trim();
    if (override != null && override.isNotEmpty) {
      result.collection.name = override;
    }
    return _addImportedCollection(result.collection, result.warnings);
  }

  /// Import a HAR 1.2 export from pasted JSON or a file path.
  Future<List<String>> importHarCollection(
    String source, {
    String? name,
  }) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('Paste a HAR export or a path to one.');
    }
    final isDocument = har_import.looksLikeHarDocument(trimmed);
    final document = isDocument ? source : _readImportFile(trimmed);
    final result = har_import.importHarCollection(
      document,
      fallbackName: _importCollectionName(
        trimmed,
        isDocument: isDocument,
        name: name,
        fallbackName: har_import.defaultHarCollectionName,
        extensions: const ['har', 'json'],
      ),
    );
    final override = name?.trim();
    if (override != null && override.isNotEmpty) {
      result.collection.name = override;
    }
    return _addImportedCollection(result.collection, result.warnings);
  }

  /// Import a Bruno `.bru` file or OpenCollection YAML from pasted text/path.
  Future<List<String>> importBruno(String source, {String? name}) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('Paste a Bruno request or a path to one.');
    }
    final isDocument = looksLikeBrunoDocument(trimmed);
    final document = isDocument ? source : _readImportFile(trimmed);
    final result = importBrunoRequest(
      document,
      fallbackName: _importCollectionName(
        trimmed,
        isDocument: isDocument,
        name: name,
        fallbackName: defaultBrunoCollectionName,
        extensions: const ['bru', 'yml', 'yaml'],
      ),
    );
    final override = name?.trim();
    if (override != null && override.isNotEmpty) {
      result.collection.name = override;
    }
    return _addImportedCollection(result.collection, result.warnings);
  }

  /// Import a Requestly API Client JSON export from pasted text or a path.
  ///
  /// Every root collection in the export is appended to the workspace. Nested
  /// Requestly collections become folders, and unsupported request types or
  /// body/script features are reported through [importWarnings].
  Future<List<String>> importRequestly(String source, {String? name}) async {
    final trimmed = source.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('Paste a Requestly export or a path.');
    }
    final isDocument =
        requestly_import.looksLikeRequestlyDocument(trimmed) ||
        trimmed.startsWith('{') ||
        trimmed.startsWith('[');
    final document = isDocument ? source : _readImportFile(trimmed);
    final result = requestly_import.importRequestly(
      document,
      fallbackName: requestly_import.defaultRequestlyCollectionName,
    );
    final warnings = [...result.warnings];
    final override = name?.trim();
    if (override != null && override.isNotEmpty) {
      result.collections.first.name = override;
      if (result.collections.length > 1) {
        warnings.add(
          'Collection name "$override" was applied only to the first of '
          '${result.collections.length} imported collections.',
        );
      }
    }
    collections = [...collections, ...result.collections];
    _collectionVersion++;
    _previewRevision++;
    _invalidateStoredRequestCaches();
    for (final collection in result.collections) {
      _savedJson.remove(collection.id);
    }
    selectedCollectionId = result.collections.first.id;
    selectedRequestId = null;
    selectedFolderId = null;
    importWarnings = warnings;
    _notify();
    if (connected) {
      for (final collection in result.collections) {
        await saveCollection(collection);
      }
    } else {
      importWarnings = [
        ...warnings,
        'Offline: the imported collection is local until the daemon reconnects.',
      ];
      _notify(builder: false, response: false, sidebar: true);
    }
    return importWarnings;
  }

  static String _readImportFile(String path) {
    final file = File(path);
    if (!file.existsSync()) {
      throw FormatException('File not found: $path');
    }
    try {
      return file.readAsStringSync();
    } catch (error) {
      throw FormatException('Could not read "$path": $error');
    }
  }

  static String _importCollectionName(
    String source, {
    required bool isDocument,
    required String fallbackName,
    required List<String> extensions,
    String? name,
  }) {
    final override = name?.trim();
    if (override != null && override.isNotEmpty) return override;
    if (!isDocument) {
      final fileName = source.split(Platform.pathSeparator).last;
      final dot = fileName.lastIndexOf('.');
      if (dot > 0) {
        final extension = fileName.substring(dot + 1).toLowerCase();
        if (extensions.contains(extension)) {
          final stem = fileName.substring(0, dot).trim();
          if (stem.isNotEmpty) return stem;
        }
      }
      final trimmedFile = fileName.trim();
      if (trimmedFile.isNotEmpty) return trimmedFile;
    }
    return fallbackName;
  }

  Future<List<String>> _addImportedCollection(
    ApiCollection collection,
    List<String> warnings,
  ) async {
    collections = [...collections, collection];
    _collectionVersion++;
    _previewRevision++;
    _invalidateStoredRequestCaches();
    _savedJson.remove(collection.id);
    selectedCollectionId = collection.id;
    selectedRequestId = null;
    selectedFolderId = null;
    importWarnings = warnings;
    _notify();
    if (connected) {
      await saveCollection(collection);
    } else {
      importWarnings = [
        ...warnings,
        'Offline: the imported collection is local until the daemon reconnects.',
      ];
      _notify(builder: false, response: false, sidebar: true);
    }
    return importWarnings;
  }

  Future<String> exportPostman(ApiCollection collection) async {
    final directory = downloadDirectory ?? _defaultDownloadDirectory();
    final path =
        '$directory${Platform.pathSeparator}'
        '${apiPostmanFileName(collection.name)}';
    final warnings = <String>[];
    final document = encodePostmanCollection(collection, warnings: warnings);
    lastExportWarnings = warnings;
    final file = File(path);
    file.parent.createSync(recursive: true);
    file.writeAsStringSync(document, flush: true);
    return path;
  }

  static String _defaultDownloadDirectory() {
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

  static String _describe(Object error) {
    final text = error.toString();
    if (text.startsWith('Exception: ')) return text.substring(11);
    if (text.startsWith('OAuth2Exception: ')) return text.substring(17);
    return text;
  }

  void _notify({
    bool builder = true,
    bool response = true,
    bool sidebar = true,
  }) {
    if (_disposed) return;
    if (builder) _builderRevision.value++;
    if (response) _responseRevision.value++;
    if (sidebar) _sidebarRevision.value++;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _builderRevision.dispose();
    _responseRevision.dispose();
    _sidebarRevision.dispose();
    super.dispose();
  }
}
