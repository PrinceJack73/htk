/// API testing client documents.
///
/// The daemon treats collection documents as opaque JSON (it only assigns and
/// retains ids), so every type here owns its own tolerant reader. A malformed
/// item is skipped with a warning instead of failing the whole document.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'assertions.dart';
import '../graphql/operations.dart';

/// Current collection document version. Readers accept older documents and
/// keep unknown future versions intact on a best-effort basis.
const int apiCollectionVersion = 3;

/// Methods offered by the builder. Free-form methods are still accepted from
/// imports and the URL bar.
const List<String> apiMethods = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
];

const List<String> apiHttpVersions = ['auto', 'h1', 'h2', 'h3'];

int _apiIdCounter = 0;

/// Stable-enough local id. The daemon may retain or replace it on save.
String apiNewId(String prefix) {
  _apiIdCounter++;
  final stamp = DateTime.now().microsecondsSinceEpoch;
  return '${prefix}_${stamp.toRadixString(36)}_${_apiIdCounter.toRadixString(36)}';
}

/// Lowercase, filesystem-safe stem used by Postman export.
String safeApiFileName(String label) {
  var safe = label
      .trim()
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9._-]+'), '-')
      .replaceAll(RegExp('-{2,}'), '-')
      .replaceAll(RegExp(r'^[-.]+'), '')
      .replaceAll(RegExp(r'[-.]+$'), '');
  if (safe.length > 80) safe = safe.substring(0, 80);
  return safe.isEmpty ? 'collection' : safe;
}

String apiPostmanFileName(String collectionName) =>
    'htk-${safeApiFileName(collectionName)}.postman.json';

// ---------------------------------------------------------------------------
// Tolerant scalar readers
// ---------------------------------------------------------------------------

String _string(Object? value, [String fallback = '']) =>
    value is String ? value : (value == null ? fallback : '$value');

String? _nullableString(Object? value) {
  if (value == null) return null;
  final text = '$value';
  return text.isEmpty ? null : text;
}

bool _bool(Object? value, [bool fallback = false]) {
  if (value is bool) return value;
  if (value is num) return value != 0;
  if (value is String) {
    final lower = value.toLowerCase();
    if (lower == 'true' || lower == '1') return true;
    if (lower == 'false' || lower == '0') return false;
  }
  return fallback;
}

int _int(Object? value, int fallback) {
  if (value is num) return value.toInt();
  if (value is String) return int.tryParse(value.trim()) ?? fallback;
  return fallback;
}

Map<String, dynamic> _map(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) return Map<String, dynamic>.from(value);
  return const {};
}

List<dynamic> _list(Object? value) => value is List ? value : const [];

Map<String, dynamic> _cloneJsonObject(Map<String, dynamic> source) => {
  for (final entry in source.entries) entry.key: _cloneJsonValue(entry.value),
};

Object? _cloneJsonValue(Object? value) {
  if (value is Map) return _cloneJsonObject(_map(value));
  if (value is List) return [for (final item in value) _cloneJsonValue(item)];
  return value;
}

// ---------------------------------------------------------------------------
// Key/value pairs (headers, query params, variables)
// ---------------------------------------------------------------------------

/// One editable name/value row. `enabled` keeps a row visible but out of the
/// wire request, matching Postman's disabled-header behaviour.
class ApiKeyValue {
  ApiKeyValue({String? id, this.key = '', this.value = '', this.enabled = true})
    : id = id ?? apiNewId('kv');

  final String id;
  String key;
  String value;
  bool enabled;

  ApiKeyValue copy() =>
      ApiKeyValue(id: id, key: key, value: value, enabled: enabled);

  Map<String, dynamic> toJson() => {
    'id': id,
    'key': key,
    'value': value,
    'enabled': enabled,
  };

  /// Wire representation: RequestSpec headers carry only name/value.
  Map<String, dynamic> toWireJson() => {'name': key, 'value': value};

  factory ApiKeyValue.fromJson(
    Object? raw, {
    List<String>? warnings,
    String nameKey = 'name',
    String valueKey = 'value',
  }) {
    final map = _map(raw);
    String? name = _nullableString(map['key']) ?? _nullableString(map[nameKey]);
    String? value =
        _nullableString(map[valueKey]) ?? _nullableString(map['val']);
    if (name == null && value == null && map.isNotEmpty) {
      warnings?.add('Skipped a key/value row without a name or value.');
    }
    return ApiKeyValue(
      id: _nullableString(map['id']),
      key: name ?? '',
      value: value ?? '',
      enabled: !_bool(map['disabled'], false) && _bool(map['enabled'], true),
    );
  }

  /// Postman header/query shape (`key`, `value`, optional `disabled`).
  factory ApiKeyValue.fromPostman(Object? raw, {List<String>? warnings}) =>
      ApiKeyValue.fromJson(raw, warnings: warnings);
}

// ---------------------------------------------------------------------------
// Variables and environments
// ---------------------------------------------------------------------------

/// One named variable. `secret` values are never stored in JSON: the store
/// strips them and the controller resolves the Keychain value at send time.
class ApiVariable {
  ApiVariable({
    String? id,
    this.key = '',
    this.value = '',
    this.secret = false,
    this.enabled = true,
  }) : id = id ?? apiNewId('var');

  final String id;
  String key;
  String value;
  bool secret;
  bool enabled;

  ApiVariable copy() => ApiVariable(
    id: id,
    key: key,
    value: value,
    secret: secret,
    enabled: enabled,
  );

  /// Storage/export document. Secret values are always written empty.
  Map<String, dynamic> toJson({bool redactSecrets = true}) => {
    'id': id,
    'key': key,
    'value': secret && redactSecrets ? '' : value,
    'secret': secret,
    'enabled': enabled,
  };

  factory ApiVariable.fromJson(Object? raw) {
    final map = _map(raw);
    return ApiVariable(
      id: _nullableString(map['id']),
      key: _string(map['key'] ?? map['name']),
      value: _string(map['value']),
      secret:
          _bool(map['secret']) ||
          _string(map['type']).toLowerCase() == 'secret',
      enabled: !_bool(map['disabled'], false) && _bool(map['enabled'], true),
    );
  }
}

/// A named environment: a set of variables selected in the API page.
class ApiEnvironment {
  ApiEnvironment({
    String? id,
    this.name = 'New environment',
    List<ApiVariable>? variables,
  }) : id = id ?? apiNewId('env'),
       variables = variables ?? [];

  final String id;
  String name;
  List<ApiVariable> variables;

  ApiEnvironment copy() => ApiEnvironment(
    id: id,
    name: name,
    variables: [for (final variable in variables) variable.copy()],
  );

  Map<String, dynamic> toJson() => {
    'version': 1,
    'id': id,
    'name': name,
    'variables': [
      for (final variable in variables) variable.toJson(redactSecrets: true),
    ],
  };

  factory ApiEnvironment.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final name = _string(map['name']).trim();
    if (name.isEmpty) warnings?.add('An environment has no name.');
    return ApiEnvironment(
      id: _nullableString(map['id']),
      name: name.isEmpty ? 'Untitled environment' : name,
      variables: [
        for (final variable in _list(map['variables'] ?? map['values']))
          if (_map(variable).isNotEmpty) ApiVariable.fromJson(variable),
      ],
    );
  }
}

/// Workspace-wide variables, shared by every collection and environment.
class ApiGlobals {
  ApiGlobals({List<ApiVariable>? variables}) : variables = variables ?? [];

  List<ApiVariable> variables;

  ApiGlobals copy() => ApiGlobals(
    variables: [for (final variable in variables) variable.copy()],
  );

  Map<String, dynamic> toJson() => {
    'version': 1,
    'variables': [
      for (final variable in variables) variable.toJson(redactSecrets: true),
    ],
  };

  factory ApiGlobals.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    if (raw != null && map.isEmpty) {
      warnings?.add('Globals document was not an object; starting empty.');
    }
    return ApiGlobals(
      variables: [
        for (final variable in _list(map['variables'] ?? map['values']))
          if (_map(variable).isNotEmpty) ApiVariable.fromJson(variable),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const String _apiTokenNoiseChars =
    r'\s\u0000-\u001F\u007F-\u009F\u00A0\u1680\u2000-\u200F'
    r'\u2028-\u202F\u205F\u2060\u2066-\u2069\u3000\uFEFF';
final RegExp _apiTokenNoise = RegExp('[$_apiTokenNoiseChars]+', unicode: true);
final RegExp _apiBearerPrefix = RegExp(
  '^bearer(?:[$_apiTokenNoiseChars]+|\$)',
  caseSensitive: false,
  unicode: true,
);

/// Normalize a Bearer/OAuth token for the `Authorization` header.
///
/// Pasting tokens from terminals, files or websites often brings surrounding
/// whitespace, a trailing CR/LF, zero-width marks, or the whole `Bearer ...`
/// header value. Those make a header value invalid when it reaches the daemon,
/// so leading noise and an accidental `Bearer` scheme are removed, as are all
/// whitespace/control characters. Other visible token characters are kept.
String normalizeApiBearerToken(String raw) {
  var value = raw.replaceFirst(
    RegExp('^[$_apiTokenNoiseChars]+', unicode: true),
    '',
  );
  final prefix = _apiBearerPrefix.firstMatch(value);
  if (prefix != null) {
    value = value.substring(prefix.end);
  }
  return value.replaceAll(_apiTokenNoise, '');
}

String? _bearerHeaderValue(String raw) {
  final token = normalizeApiBearerToken(raw);
  return token.isEmpty ? null : 'Bearer $token';
}

enum ApiAuthType {
  inherit,
  session,
  none,
  basic,
  bearer,
  apiKey,
  oauth2,
  digest,
}

enum ApiOAuth2Grant { clientCredentials, password, refreshToken }

class ApiAuth {
  ApiAuth({
    this.type = ApiAuthType.inherit,
    this.username = '',
    this.password = '',
    this.token = '',
    this.apiKeyName = '',
    this.apiKeyValue = '',
    this.apiKeyInHeader = true,
    this.oauthTokenUrl = '',
    this.oauthClientId = '',
    this.oauthClientSecret = '',
    this.oauthScope = '',
    this.oauthGrant = ApiOAuth2Grant.clientCredentials,
    this.oauthRefreshToken = '',
    this.oauthLastRefreshAt,
    this.oauthAccessTokenExpiresAt,
  });

  ApiAuthType type;
  String username;
  String password;
  String token;

  /// API key auth: header name (or query key) and its value.
  String apiKeyName;
  String apiKeyValue;

  /// True for an `X-Api-Key` header, false for a query parameter.
  bool apiKeyInHeader;

  /// OAuth 2.0: token endpoint and client credentials.
  String oauthTokenUrl;
  String oauthClientId;
  String oauthClientSecret;
  String oauthScope;
  ApiOAuth2Grant oauthGrant;

  /// Refresh grant: the long-lived token sent to the token endpoint. It is
  /// stored with the other OAuth auth fields in the collection document (the
  /// same path already used for the client secret), never in diagnostics.
  String oauthRefreshToken;

  /// Safe, non-secret OAuth bookkeeping shown in the auth editor. The access
  /// token itself is never persisted; only when it was refreshed and when it
  /// expires.
  DateTime? oauthLastRefreshAt;
  DateTime? oauthAccessTokenExpiresAt;

  bool get isConfigured => switch (type) {
    ApiAuthType.inherit => false,
    ApiAuthType.session => true,
    ApiAuthType.none => false,
    ApiAuthType.basic => username.isNotEmpty || password.isNotEmpty,
    ApiAuthType.bearer => token.isNotEmpty,
    ApiAuthType.apiKey => apiKeyName.isNotEmpty,
    ApiAuthType.oauth2 =>
      oauthTokenUrl.isNotEmpty &&
          (oauthClientId.isNotEmpty ||
              (oauthGrant == ApiOAuth2Grant.refreshToken &&
                  oauthRefreshToken.isNotEmpty)),
    ApiAuthType.digest => username.isNotEmpty || password.isNotEmpty,
  };

  /// Resolve inheritance: `inherit` takes the collection-level auth, and a
  /// collection that also inherits has no auth at all.
  ApiAuth effective({ApiAuth? collection}) {
    if (type != ApiAuthType.inherit) return this;
    final inherited = collection;
    if (inherited == null || inherited.type == ApiAuthType.inherit) {
      return ApiAuth(type: ApiAuthType.none);
    }
    return inherited;
  }

  ApiAuth copy() => ApiAuth(
    type: type,
    username: username,
    password: password,
    token: token,
    apiKeyName: apiKeyName,
    apiKeyValue: apiKeyValue,
    apiKeyInHeader: apiKeyInHeader,
    oauthTokenUrl: oauthTokenUrl,
    oauthClientId: oauthClientId,
    oauthClientSecret: oauthClientSecret,
    oauthScope: oauthScope,
    oauthGrant: oauthGrant,
    oauthRefreshToken: oauthRefreshToken,
    oauthLastRefreshAt: oauthLastRefreshAt,
    oauthAccessTokenExpiresAt: oauthAccessTokenExpiresAt,
  );

  Map<String, dynamic> toJson() => {
    'type': switch (type) {
      ApiAuthType.apiKey => 'apikey',
      _ => type.name,
    },
    'username': username,
    'password': password,
    'token': token,
    'api_key_name': apiKeyName,
    'api_key_value': apiKeyValue,
    'api_key_in': apiKeyInHeader ? 'header' : 'query',
    'oauth_token_url': oauthTokenUrl,
    'oauth_client_id': oauthClientId,
    'oauth_client_secret': oauthClientSecret,
    'oauth_scope': oauthScope,
    'oauth_grant': oauthGrant.name,
    'oauth_refresh_token': oauthRefreshToken,
    if (oauthLastRefreshAt != null)
      'oauth_last_refresh_at': oauthLastRefreshAt!.toUtc().toIso8601String(),
    if (oauthAccessTokenExpiresAt != null)
      'oauth_access_token_expires_at': oauthAccessTokenExpiresAt!
          .toUtc()
          .toIso8601String(),
  };

  /// The daemon `auth` object. Only Digest is passed through: Basic, Bearer
  /// and API-key auth become headers/query rows in the UI, and OAuth 2.0 is
  /// exchanged for a bearer token before sending.
  Map<String, dynamic>? toSendJson() => switch (type) {
    ApiAuthType.digest => {
      'type': 'digest',
      'username': username,
      'password': password,
    },
    _ => null,
  };

  /// Authorization header value, or null when there is nothing to send.
  String? get authorizationValue => switch (type) {
    ApiAuthType.none ||
    ApiAuthType.inherit ||
    ApiAuthType.session ||
    ApiAuthType.apiKey => null,
    ApiAuthType.oauth2 => _bearerHeaderValue(token),
    ApiAuthType.digest => null,
    ApiAuthType.basic =>
      'Basic ${base64Encode(utf8.encode('$username:$password'))}',
    ApiAuthType.bearer => _bearerHeaderValue(token),
  };

  /// API-key row applied to headers or the query string.
  (String, String)? get apiKeyRow {
    if (type != ApiAuthType.apiKey || apiKeyName.isEmpty) return null;
    return (apiKeyName, apiKeyValue);
  }

  /// Copy with every string run through [resolve] (variable substitution).
  ApiAuth resolveStrings(String Function(String) resolve) {
    final next = copy();
    next.username = resolve(username);
    next.password = resolve(password);
    next.token = resolve(token);
    next.apiKeyName = resolve(apiKeyName);
    next.apiKeyValue = resolve(apiKeyValue);
    next.oauthTokenUrl = resolve(oauthTokenUrl);
    next.oauthClientId = resolve(oauthClientId);
    next.oauthClientSecret = resolve(oauthClientSecret);
    next.oauthScope = resolve(oauthScope);
    next.oauthRefreshToken = resolve(oauthRefreshToken);
    return next;
  }

  factory ApiAuth.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final type = _string(map['type']).toLowerCase().replaceAll('_', '');
    final parsed = switch (type) {
      '' || 'none' || 'noauth' => ApiAuthType.none,
      'inherit' || 'inherited' => ApiAuthType.inherit,
      'session' => ApiAuthType.session,
      'basic' => ApiAuthType.basic,
      'bearer' => ApiAuthType.bearer,
      'apikey' => ApiAuthType.apiKey,
      'oauth2' || 'oauth' => ApiAuthType.oauth2,
      'digest' => ApiAuthType.digest,
      _ => null,
    };
    if (parsed == null) {
      warnings?.add('Unsupported auth type "$type"; kept as none.');
    }
    // Postman stores auth fields in an array: [{key: token, value: ...}].
    String field(String name) {
      final direct = _nullableString(map[name]);
      if (direct != null) return direct;
      for (final entry in _list(map[type.isEmpty ? 'none' : type])) {
        final item = _map(entry);
        if (_string(item['key']) == name) return _string(item['value']);
      }
      return '';
    }

    // The workspace document uses `oauth_*` keys while Postman uses an array
    // of camelCase fields. Accept both, plus the older direct keys.
    String oauthField(
      String name,
      String internalKey, {
      List<String>? aliases,
    }) {
      final direct = field(name);
      if (direct.isNotEmpty) return direct;
      for (final alias in aliases ?? const <String>[]) {
        final value = field(alias);
        if (value.isNotEmpty) return value;
      }
      return _string(map[internalKey]);
    }

    final keyLocation = field('in').toLowerCase().isEmpty
        ? _string(map['api_key_in'], 'header')
        : field('in');
    final postmanTokenUrl = field('accessTokenUrl').isEmpty
        ? field('authUrl')
        : field('accessTokenUrl');
    final grant =
        (field('grant_type').isEmpty
                ? _string(map['oauth_grant'])
                : field('grant_type'))
            .toLowerCase()
            .replaceAll('_', '');
    DateTime? oauthTime(String key) {
      final raw = map[key];
      if (raw == null) return null;
      return DateTime.tryParse('$raw')?.toUtc();
    }

    return ApiAuth(
      type: parsed ?? ApiAuthType.none,
      username: field('username'),
      password: field('password'),
      token: field('token') == '' ? field('accessToken') : field('token'),
      apiKeyName: field('key'),
      apiKeyValue: field('value'),
      apiKeyInHeader: keyLocation.toLowerCase() != 'query',
      oauthTokenUrl: postmanTokenUrl.isEmpty
          ? _string(map['oauth_token_url'])
          : postmanTokenUrl,
      oauthClientId: oauthField('clientId', 'oauth_client_id'),
      oauthClientSecret: oauthField('clientSecret', 'oauth_client_secret'),
      oauthScope: oauthField('scope', 'oauth_scope'),
      oauthGrant: switch (grant) {
        'password' => ApiOAuth2Grant.password,
        'refreshtoken' => ApiOAuth2Grant.refreshToken,
        _ => ApiOAuth2Grant.clientCredentials,
      },
      oauthRefreshToken: oauthField(
        'refreshToken',
        'oauth_refresh_token',
        aliases: const ['refresh_token'],
      ),
      oauthLastRefreshAt: oauthTime('oauth_last_refresh_at'),
      oauthAccessTokenExpiresAt: oauthTime('oauth_access_token_expires_at'),
    );
  }
}

// ---------------------------------------------------------------------------
// Body and settings
// ---------------------------------------------------------------------------

enum ApiBodyMode { none, raw, json, base64, multipart, graphql }

/// One multipart/form-data row. Text rows carry [value]; file rows carry the
/// local [path] and optional [filename]/[contentType] overrides.
class ApiMultipartField {
  ApiMultipartField({
    String? id,
    this.name = '',
    this.value = '',
    this.path = '',
    this.filename = '',
    this.contentType = '',
    this.isFile = false,
    this.enabled = true,
  }) : id = id ?? apiNewId('mp');

  final String id;
  String name;

  /// Text-row value. Unused for file rows.
  String value;

  /// Absolute or ~-relative path of the file to upload.
  String path;

  /// Overrides the filename sent in Content-Disposition.
  String filename;
  String contentType;
  bool isFile;
  bool enabled;

  ApiMultipartField copy() => ApiMultipartField(
    id: id,
    name: name,
    value: value,
    path: path,
    filename: filename,
    contentType: contentType,
    isFile: isFile,
    enabled: enabled,
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'value': value,
    'path': path,
    'filename': filename,
    'content_type': contentType,
    'is_file': isFile,
    'enabled': enabled,
  };

  /// Exact RequestSpec field shape.
  Map<String, dynamic> toWireJson() => {
    'name': name,
    if (isFile) ...{
      'path': path,
      if (filename.isNotEmpty) 'filename': filename,
      if (contentType.isNotEmpty) 'content_type': contentType,
    } else
      'value': value,
  };

  factory ApiMultipartField.fromJson(Object? raw) {
    final map = _map(raw);
    final rawType = _string(map['type']).toLowerCase();
    final path = _string(
      map['path'] ?? (map['src'] is String ? map['src'] : ''),
    );
    return ApiMultipartField(
      id: _nullableString(map['id']),
      name: _string(map['name'] ?? map['key']),
      value: _string(map['value']),
      path: path,
      filename: _string(map['filename']),
      contentType: _string(map['content_type'] ?? map['contentType']),
      isFile:
          _bool(map['is_file'], false) ||
          rawType == 'file' ||
          (path.isNotEmpty && _string(map['value']).isEmpty),
      enabled: !_bool(map['disabled'], false) && _bool(map['enabled'], true),
    );
  }
}

class ApiBody {
  ApiBody({
    this.mode = ApiBodyMode.none,
    this.text = '',
    this.base64 = '',
    List<ApiMultipartField>? multipart,
    this.graphqlVariables = '',
    this.persistedQueryId = '',
    this.operationName = '',
  }) : multipart = multipart ?? [];

  ApiBodyMode mode;
  String text;
  String base64;
  List<ApiMultipartField> multipart;

  /// Raw JSON text for the GraphQL variables editor. `text` holds the query.
  String graphqlVariables;

  /// Optional Apollo persisted-query id/hash. When set, the GraphQL body sends
  /// `extensions.persistedQuery.sha256Hash` instead of the full query text.
  String persistedQueryId;

  /// Explicit operation selected for a multi-operation GraphQL document.
  String operationName;

  String get trimmedPersistedQueryId => persistedQueryId.trim();

  /// Operation name used for send, validation and UI selection.
  ///
  /// Prefers the explicit [operationName], then a legacy JSON-envelope
  /// operationName, then the first named operation in [text]. Returns '' for
  /// anonymous-only or unparseable documents.
  String get effectiveOperationName {
    final explicit = operationName.trim();
    if (explicit.isNotEmpty) return explicit;
    final trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      try {
        final decoded = jsonDecode(trimmed);
        if (decoded is Map && decoded['operationName'] is String) {
          final name = (decoded['operationName'] as String).trim();
          if (name.isNotEmpty) return name;
        }
      } catch (_) {
        // Fall through to operation syntax scanning.
      }
    }
    for (final operation in parseGraphqlOperations(text)) {
      final name = operation.name?.trim() ?? '';
      if (name.isNotEmpty) return name;
    }
    return '';
  }

  /// Nullable alias of [effectiveOperationName] for optional call sites.
  String? get effectiveGraphqlOperationName =>
      effectiveOperationName.isEmpty ? null : effectiveOperationName;

  /// True when a non-empty, valid persisted-query id should be used.
  bool get usesPersistedQuery =>
      persistedQueryIdError == null && trimmedPersistedQueryId.isNotEmpty;

  /// Null when the field is empty or valid, otherwise an editor message.
  String? get persistedQueryIdError {
    final raw = persistedQueryId;
    if (raw.isEmpty) return null;
    final trimmed = raw.trim();
    if (trimmed.isEmpty) return 'Persisted query ID is empty.';
    if (trimmed.length > 512) return 'Persisted query ID is too long.';
    if (RegExp(r'\s').hasMatch(trimmed)) {
      return 'Persisted query ID cannot contain spaces.';
    }
    if (!RegExp(r'^[A-Za-z0-9_-]+$').hasMatch(trimmed)) {
      return 'Use letters, digits, "_" or "-" for the persisted query ID.';
    }
    return null;
  }

  bool get isEmpty => switch (mode) {
    ApiBodyMode.none => true,
    ApiBodyMode.base64 => base64.isEmpty,
    ApiBodyMode.multipart => !multipart.any(
      (field) => field.enabled && field.name.isNotEmpty,
    ),
    ApiBodyMode.graphql =>
      text.trim().isEmpty && trimmedPersistedQueryId.isEmpty,
    _ => text.isEmpty,
  };

  /// Content type implied by the body mode. Multipart is left to the sender,
  /// which writes the boundary, and raw bodies rely on the user's headers.
  String? get impliedContentType => switch (mode) {
    ApiBodyMode.json => 'application/json',
    ApiBodyMode.graphql => 'application/json',
    ApiBodyMode.base64 => 'application/octet-stream',
    _ => null,
  };

  ApiBody copy() => ApiBody(
    mode: mode,
    text: text,
    base64: base64,
    multipart: [for (final field in multipart) field.copy()],
    graphqlVariables: graphqlVariables,
    persistedQueryId: persistedQueryId,
    operationName: operationName,
  );

  /// Storage document, tolerant of older fields.
  Map<String, dynamic> toJson() => switch (mode) {
    ApiBodyMode.multipart => {
      'mode': mode.name,
      'text': text,
      'base64': base64,
      'multipart': {
        'fields': [for (final field in multipart) field.toJson()],
      },
    },
    ApiBodyMode.graphql => {
      'mode': mode.name,
      'text': text,
      'base64': base64,
      'graphql_variables': graphqlVariables,
      if (persistedQueryId.trim().isNotEmpty)
        'persisted_query_id': persistedQueryId,
      if (operationName.trim().isNotEmpty) 'operation_name': operationName,
    },
    _ => {'mode': mode.name, 'text': text, 'base64': base64},
  };

  /// Exact RequestSpec body object.
  Map<String, dynamic> toWireJson() => switch (mode) {
    ApiBodyMode.multipart => {
      'mode': 'multipart',
      'multipart': {
        'fields': [
          for (final field in multipart)
            if (field.enabled && field.name.isNotEmpty) field.toWireJson(),
        ],
      },
    },
    ApiBodyMode.graphql => {
      'mode': 'graphql',
      'text': jsonEncode(_graphqlPayload()),
    },
    _ => {'mode': mode.name, 'text': text, 'base64': base64},
  };

  /// GraphQL request envelope. A valid persisted-query id replaces the full
  /// query with the Apollo automatic-persisted-query extension.
  Map<String, dynamic> _graphqlPayload() {
    final variables = _graphqlVariablesObject();
    final selectedOperationName = effectiveOperationName;
    if (!usesPersistedQuery) {
      return {
        'query': text,
        'variables': variables,
        if (selectedOperationName.isNotEmpty)
          'operationName': selectedOperationName,
      };
    }
    return {
      'extensions': {
        'persistedQuery': {'version': 1, 'sha256Hash': trimmedPersistedQueryId},
      },
      'variables': variables,
      if (selectedOperationName.isNotEmpty)
        'operationName': selectedOperationName,
    };
  }

  Object? _graphqlVariablesObject() {
    final trimmed = graphqlVariables.trim();
    if (trimmed.isEmpty) return const <String, dynamic>{};
    try {
      return jsonDecode(trimmed);
    } catch (_) {
      // Keep the request sendable; the UI flags invalid JSON before sending.
      return const <String, dynamic>{};
    }
  }

  bool get hasInvalidGraphqlVariables {
    final trimmed = graphqlVariables.trim();
    if (trimmed.isEmpty) return false;
    try {
      jsonDecode(trimmed);
      return false;
    } catch (_) {
      return true;
    }
  }

  /// Bytes for the response viewer or a saved/imported payload.
  Uint8List? toBytes() => switch (mode) {
    ApiBodyMode.none => null,
    ApiBodyMode.base64 => _tryBase64(base64),
    ApiBodyMode.graphql => Uint8List.fromList(
      utf8.encode(jsonEncode(_graphqlPayload())),
    ),
    _ => Uint8List.fromList(utf8.encode(text)),
  };

  static Uint8List? _tryBase64(String value) {
    try {
      return base64Decode(value.trim());
    } catch (_) {
      return null;
    }
  }

  ApiBody resolveStrings(String Function(String) resolve) {
    final next = copy();
    next.text = resolve(text);
    next.base64 = resolve(base64);
    next.graphqlVariables = resolve(graphqlVariables);
    next.persistedQueryId = resolve(persistedQueryId);
    for (final field in next.multipart) {
      field.name = resolve(field.name);
      field.value = resolve(field.value);
      field.path = resolve(field.path);
      field.filename = resolve(field.filename);
      field.contentType = resolve(field.contentType);
    }
    return next;
  }

  factory ApiBody.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final modeText = _string(map['mode']).toLowerCase();
    final mode = switch (modeText) {
      '' || 'none' => ApiBodyMode.none,
      'raw' => ApiBodyMode.raw,
      'json' => ApiBodyMode.json,
      'base64' => ApiBodyMode.base64,
      'multipart' || 'formdata' => ApiBodyMode.multipart,
      'graphql' => ApiBodyMode.graphql,
      _ => null,
    };
    if (mode == null) {
      warnings?.add('Unsupported body mode "$modeText"; kept as raw.');
    }
    var text = _string(map['text'] ?? map['raw']);
    var graphqlVariables = _string(map['graphql_variables']);
    var persistedQueryId = _string(
      map['persisted_query_id'] ?? map['persistedQueryId'],
    ).trim();
    var operationName = _string(map['operation_name'] ?? map['operationName'])
        .trim();
    if ((mode ?? ApiBodyMode.raw) == ApiBodyMode.graphql) {
      // A GraphQL body stores its query in `text`, but accept the Postman /
      // envelope form too: {"query": "...", "variables": {...}}.
      try {
        final decoded = jsonDecode(text);
        if (decoded is Map) {
          if (decoded['query'] is String) {
            text = decoded['query'] as String;
          }
          if (graphqlVariables.isEmpty && decoded['variables'] != null) {
            final variables = decoded['variables'];
            graphqlVariables = variables is String
                ? variables
                : const JsonEncoder.withIndent('  ').convert(variables);
          }
          if (persistedQueryId.isEmpty) {
            final persisted = _map(
              _map(decoded['extensions'])['persistedQuery'],
            );
            persistedQueryId = _string(
              persisted['sha256Hash'] ?? persisted['id'],
            ).trim();
          }
          if (operationName.isEmpty && decoded['operationName'] is String) {
            operationName = (decoded['operationName'] as String).trim();
          }
        }
      } catch (_) {
        // Plain query text is the normal storage form.
      }
    }
    final multipart = [
      for (final field in _list(_map(map['multipart'])['fields']))
        if (_map(field).isNotEmpty) ApiMultipartField.fromJson(field),
    ];
    return ApiBody(
      mode: mode ?? ApiBodyMode.raw,
      text: text,
      base64: _string(map['base64']),
      multipart: multipart,
      graphqlVariables: graphqlVariables,
      persistedQueryId: persistedQueryId,
      operationName: operationName,
    );
  }
}

class ApiSettings {
  ApiSettings({
    this.timeoutMs = 30000,
    this.followRedirects = true,
    this.maxRedirects = 5,
    this.httpVersion = 'auto',
    this.verifyTls = true,
    this.cookies = true,
    this.attachLocalCookieJar = false,
  });

  int timeoutMs;
  bool followRedirects;
  int maxRedirects;
  String httpVersion;
  bool verifyTls;

  /// Per-request cookie jar (daemon-side), on by default.
  bool cookies;

  /// Opt-in: attach cookies from the local `~/.htk/cookies.json` jar when the
  /// request does not already carry a Cookie header. Off by default and
  /// never sent to the daemon (the header is added before the request).
  bool attachLocalCookieJar;

  ApiSettings copy() => ApiSettings(
    timeoutMs: timeoutMs,
    followRedirects: followRedirects,
    maxRedirects: maxRedirects,
    httpVersion: httpVersion,
    verifyTls: verifyTls,
    cookies: cookies,
    attachLocalCookieJar: attachLocalCookieJar,
  );

  /// The exact RequestSpec settings object sent to the daemon.
  Map<String, dynamic> toJson() => {
    'timeout_ms': timeoutMs,
    'follow_redirects': followRedirects,
    'max_redirects': maxRedirects,
    'http_version': httpVersion,
    'verify_tls': verifyTls,
    'cookies': cookies,
  };

  /// Collection/export form. `attach_local_cookie_jar` is UI-only, so older
  /// readers default it to false and the daemon never sees it.
  Map<String, dynamic> toStorageJson() => {
    ...toJson(),
    'attach_local_cookie_jar': attachLocalCookieJar,
  };

  ApiSettings resolveStrings(String Function(String) resolve) {
    final timeout = int.tryParse(resolve('$timeoutMs').trim());
    final redirects = int.tryParse(resolve('$maxRedirects').trim());
    final next = copy();
    if (timeout != null) next.timeoutMs = timeout.clamp(1, 600000);
    if (redirects != null) next.maxRedirects = redirects.clamp(0, 50);
    next.httpVersion = resolve(httpVersion);
    return next;
  }

  factory ApiSettings.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final timeout = _int(map['timeout_ms'] ?? map['timeoutMs'], 30000);
    final maxRedirects = _int(map['max_redirects'] ?? map['maxRedirects'], 5);
    final version = _string(map['http_version'] ?? map['httpVersion'])
        .toLowerCase();
    final resolved = apiHttpVersions.contains(version) ? version : 'auto';
    if (version.isNotEmpty && !apiHttpVersions.contains(version)) {
      warnings?.add('Unsupported HTTP version "$version"; using auto.');
    }
    return ApiSettings(
      timeoutMs: timeout.clamp(1, 600000),
      followRedirects: _bool(
        map['follow_redirects'] ?? map['followRedirects'],
        true,
      ),
      maxRedirects: maxRedirects.clamp(0, 50),
      httpVersion: resolved,
      verifyTls: _bool(map['verify_tls'] ?? map['verifyTls'], true),
      cookies: _bool(map['cookies'], true),
      attachLocalCookieJar: _bool(
        map['attach_local_cookie_jar'] ?? map['attachLocalCookieJar'],
        false,
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Team comments
// ---------------------------------------------------------------------------

/// One portable team note attached to a request.
///
/// Comments are saved inside the collection document, so they travel with
/// exports/imports and redacted share reports. They are never part of the
/// request sent to the daemon.
class ApiComment {
  ApiComment({
    String? id,
    this.author = '',
    this.text = '',
    DateTime? createdAt,
  }) : id = id ?? apiNewId('cmt'),
       createdAt = createdAt ?? DateTime.now();

  final String id;
  String author;
  String text;
  DateTime createdAt;

  ApiComment copy() =>
      ApiComment(id: id, author: author, text: text, createdAt: createdAt);

  /// `created_at` is UTC ISO-8601 so the document is readable and portable.
  Map<String, dynamic> toJson() => {
    'id': id,
    'author': author,
    'text': text,
    'created_at': createdAt.toUtc().toIso8601String(),
  };

  factory ApiComment.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    if (map.isEmpty) {
      warnings?.add('Skipped an empty request comment.');
    }
    final created =
        _commentTime(
          map['created_at'] ??
              map['createdAt'] ??
              map['timestamp'] ??
              map['created_at_ms'] ??
              map['created_at_epoch'],
        ) ??
        DateTime.now();
    return ApiComment(
      id: _nullableString(map['id']),
      author: _string(map['author'] ?? map['user'] ?? map['created_by']),
      text: _string(map['text'] ?? map['comment'] ?? map['body']),
      createdAt: created,
    );
  }
}

/// Tolerant ISO/epoch reader. Epoch values below ~1e11 are treated as seconds
/// and larger values as milliseconds.
DateTime? _commentTime(Object? value) {
  if (value == null) return null;
  if (value is num) return _commentEpoch(value);
  final text = '$value'.trim();
  if (text.isEmpty) return null;
  final parsed = DateTime.tryParse(text);
  if (parsed != null) return parsed;
  final numeric = num.tryParse(text);
  return numeric == null ? null : _commentEpoch(numeric);
}

DateTime _commentEpoch(num value) {
  final millis = value.abs() < 100000000000
      ? (value * 1000).round()
      : value.round();
  return DateTime.fromMillisecondsSinceEpoch(millis, isUtc: true);
}

List<ApiComment> _parseComments(Object? raw, List<String>? warnings) {
  final comments = <ApiComment>[];
  for (final item in _list(raw)) {
    final map = _map(item);
    final text = _string(map['text'] ?? map['comment'] ?? map['body']);
    if (map.isEmpty || text.trim().isEmpty) {
      warnings?.add('Skipped an empty request comment.');
      continue;
    }
    comments.add(ApiComment.fromJson(map, warnings: warnings));
  }
  return comments;
}

// ---------------------------------------------------------------------------
// Request spec and request nodes
// ---------------------------------------------------------------------------

/// Method/URL/headers/body/settings, exactly the daemon's RequestSpec.
class ApiRequestSpec {
  ApiRequestSpec({
    this.method = 'GET',
    this.url = '',
    List<ApiKeyValue>? headers,
    ApiBody? body,
    ApiSettings? settings,
  }) : headers = headers ?? [],
       body = body ?? ApiBody(),
       settings = settings ?? ApiSettings();

  String method;
  String url;
  List<ApiKeyValue> headers;
  ApiBody body;
  ApiSettings settings;

  ApiRequestSpec copy() => ApiRequestSpec(
    method: method,
    url: url,
    headers: [for (final header in headers) header.copy()],
    body: body.copy(),
    settings: settings.copy(),
  );

  Map<String, dynamic> toStorageJson() => {
    'method': method.toUpperCase(),
    'url': url,
    'headers': [for (final header in headers) header.toJson()],
    'body': body.toJson(),
    'settings': settings.toStorageJson(),
  };

  /// The daemon contract: no UI-only `enabled` flag on headers.
  Map<String, dynamic> toSendJson() => {
    'method': method.toUpperCase(),
    'url': url,
    'headers': [
      for (final header in headers)
        if (header.enabled && header.key.isNotEmpty) header.toWireJson(),
    ],
    'body': body.toWireJson(),
    'settings': settings.toJson(),
  };

  ApiRequestSpec resolveStrings(String Function(String) resolve) {
    final next = copy();
    next.method = resolve(method);
    next.url = resolve(url);
    for (final header in next.headers) {
      header.key = resolve(header.key);
      header.value = resolve(header.value);
    }
    next.body = body.resolveStrings(resolve);
    next.settings = settings.resolveStrings(resolve);
    return next;
  }

  factory ApiRequestSpec.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final url = _string(map['url'] ?? map['raw']);
    final (base, queryParams) = splitUrlQuery(url);
    final headers = [
      for (final header in _list(map['headers'] ?? map['header']))
        if (_map(header).isNotEmpty)
          ApiKeyValue.fromJson(header, warnings: warnings),
    ];
    return ApiRequestSpec(
      method: _string(map['method'], 'GET').toUpperCase(),
      url: base,
      headers: headers,
      body: ApiBody.fromJson(map['body'], warnings: warnings),
      settings: ApiSettings.fromJson(map['settings'], warnings: warnings),
    ).._rememberImportedQuery(queryParams);
  }

  /// Only used by [ApiRequest.fromJson] to move an inline query into `params`.
  List<ApiKeyValue> _importedQuery = const [];
  List<ApiKeyValue> takeImportedQuery() {
    final query = _importedQuery;
    _importedQuery = const [];
    return query;
  }

  void _rememberImportedQuery(List<ApiKeyValue> query) {
    _importedQuery = query;
  }
}

/// Where a chained variable is read from after a response arrives.
enum ApiExtractionSource {
  json('JSON path'),
  header('Header'),
  status('Status');

  const ApiExtractionSource(this.label);

  /// Human label used by the Tests tab editor.
  final String label;
}

/// One chained-variable rule: read [path] from a response and expose it as
/// `{{name}}` to later requests in the same runner iteration.
///
/// The value is never written back into the collection document; it only
/// lives in the run scope.
class ApiExtraction {
  ApiExtraction({
    String? id,
    this.name = '',
    this.source = ApiExtractionSource.json,
    this.path = '',
  }) : id = id ?? apiNewId('ext');

  final String id;
  String name;
  ApiExtractionSource source;

  /// JSON path, header name, or unused for [ApiExtractionSource.status].
  String path;

  /// Variable names stay close to environment keys; spaces and `{{` would
  /// make the generated value ambiguous.
  static final RegExp namePattern = RegExp(r'^[A-Za-z_][A-Za-z0-9_.-]*$');

  /// RFC 9110 token characters, used for header-name extraction.
  static final RegExp headerNamePattern = RegExp(
    r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$",
  );

  String get trimmedName => name.trim();
  String get trimmedPath => path.trim();

  /// Null when this row is ready to run, otherwise an inline editor message.
  String? get validationError {
    final trimmed = trimmedName;
    if (trimmed.isEmpty) return 'Name is required.';
    if (!namePattern.hasMatch(trimmed)) {
      return 'Use letters, digits, "_", "." or "-"; start with a letter or "_".';
    }
    if (source == ApiExtractionSource.status) return null;
    if (trimmedPath.isEmpty) {
      return source == ApiExtractionSource.header
          ? 'Header name is required.'
          : 'JSON path is required.';
    }
    if (source == ApiExtractionSource.json) {
      return validateApiJsonPathSyntax(trimmedPath);
    }
    if (!headerNamePattern.hasMatch(trimmedPath)) {
      return 'Header name contains invalid characters.';
    }
    return null;
  }

  ApiExtraction copy({
    String? id,
    String? name,
    ApiExtractionSource? source,
    String? path,
  }) => ApiExtraction(
    id: id ?? this.id,
    name: name ?? this.name,
    source: source ?? this.source,
    path: path ?? this.path,
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'source': source.name,
    'path': path,
  };

  factory ApiExtraction.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final rawSource = _string(map['source']).trim().toLowerCase();
    final source = switch (rawSource) {
      '' ||
      'json' ||
      'jsonpath' ||
      'json_path' ||
      'path' => ApiExtractionSource.json,
      'header' => ApiExtractionSource.header,
      'status' => ApiExtractionSource.status,
      _ => null,
    };
    if (source == null) {
      warnings?.add('Unsupported extraction source "$rawSource"; using JSON.');
    }
    return ApiExtraction(
      id: _nullableString(map['id']),
      name: _string(map['name'] ?? map['key']),
      source: source ?? ApiExtractionSource.json,
      path: _string(map['path'] ?? map['target'] ?? map['json_path']),
    );
  }
}

/// Per-row inline errors, including duplicate variable names. Duplicates are
/// reported on every row that shares the name.
Map<int, String> apiExtractionErrors(List<ApiExtraction> rows) {
  final errors = <int, String>{};
  final counts = <String, int>{};
  for (final row in rows) {
    final name = row.trimmedName.toLowerCase();
    if (name.isNotEmpty) counts[name] = (counts[name] ?? 0) + 1;
  }
  for (var index = 0; index < rows.length; index++) {
    final row = rows[index];
    final error = row.validationError;
    if (error != null) {
      errors[index] = error;
      continue;
    }
    if ((counts[row.trimmedName.toLowerCase()] ?? 0) > 1) {
      errors[index] = 'Duplicate variable name "${row.trimmedName}".';
    }
  }
  return errors;
}

/// Tolerant reader for a per-request plugin id list. Empty, non-string and
/// duplicate entries are dropped so a hand-edited document cannot make the
/// same plugin run twice.
List<String> _parsePluginIds(Object? raw) {
  final ids = <String>[];
  final seen = <String>{};
  for (final item in _list(raw)) {
    if (item is! String) continue;
    final id = item.trim();
    if (id.isEmpty || !seen.add(id)) continue;
    ids.add(id);
  }
  return ids;
}

/// One request inside a collection (folder or root).
class ApiRequest extends ApiItem {
  ApiRequest({
    String? id,
    this.name = 'New request',
    ApiRequestSpec? spec,
    List<ApiKeyValue>? params,
    ApiAuth? auth,
    List<ApiVariable>? variables,
    List<ApiAssertion>? tests,
    List<ApiExtraction>? extract,
    List<ApiComment>? comments,
    List<String>? requestPluginIds,
    List<String>? responsePluginIds,
    Map<String, dynamic>? documentation,
    this.graphqlSchemaUrl = '',
  }) : id = id ?? apiNewId('req'),
       spec = spec ?? ApiRequestSpec(),
       params = params ?? [],
       auth = auth ?? ApiAuth(),
       variables = variables ?? [],
       tests = tests ?? [],
       extract = extract ?? [],
       comments = comments ?? [],
       requestPluginIds = requestPluginIds ?? [],
       responsePluginIds = responsePluginIds ?? [],
       documentation = documentation == null
           ? null
           : _cloneJsonObject(documentation);

  @override
  final String id;
  @override
  String name;
  ApiRequestSpec spec;

  /// Query rows shown in the Params tab. The URL itself stays query-free so
  /// disabled rows can be toggled without rewriting the URL.
  List<ApiKeyValue> params;
  ApiAuth auth;

  /// Request-scoped variables, the highest-precedence variable scope.
  List<ApiVariable> variables;

  /// Declarative assertions run after each send.
  List<ApiAssertion> tests;

  /// Chained-variable rules evaluated after the assertions.
  List<ApiExtraction> extract;

  /// Portable team notes. Metadata only; never sent with the request.
  List<ApiComment> comments;

  /// Plugin ids explicitly opted in to transform the outgoing request.
  ///
  /// Order is the execution order. Empty means no automatic request transform;
  /// the manual `exchange` runner is unaffected.
  List<String> requestPluginIds;

  /// Plugin ids explicitly opted in to transform the response after a send.
  List<String> responsePluginIds;

  /// Standard OpenAPI operation metadata captured at import time (resolved
  /// parameters, request body, responses, descriptions and vendor extensions).
  ///
  /// Shown by the API details dialog. Never sent with the request and omitted
  /// from the collection document when null.
  Map<String, dynamic>? documentation;

  /// Shared/exported GraphQL schema attachment URL. Device-local file
  /// references live in GraphqlSchemaStore and are never serialized here.
  String graphqlSchemaUrl;

  bool get isGraphqlRequest => spec.body.mode == ApiBodyMode.graphql;

  ApiRequest copy() => ApiRequest(
    id: id,
    name: name,
    spec: spec.copy(),
    params: [for (final param in params) param.copy()],
    auth: auth.copy(),
    variables: [for (final variable in variables) variable.copy()],
    tests: [for (final test in tests) test.copy()],
    extract: [for (final row in extract) row.copy()],
    comments: [for (final comment in comments) comment.copy()],
    requestPluginIds: List.of(requestPluginIds),
    responsePluginIds: List.of(responsePluginIds),
    documentation: documentation,
    graphqlSchemaUrl: graphqlSchemaUrl,
  );

  @override
  Map<String, dynamic> toJson() => {
    'type': 'request',
    'id': id,
    'name': name,
    ...spec.toStorageJson(),
    'params': [for (final param in params) param.toJson()],
    'auth': auth.toJson(),
    'variables': [for (final variable in variables) variable.toJson()],
    'tests': [for (final test in tests) test.toJson()],
    'extract': [for (final row in extract) row.toJson()],
    'comments': [for (final comment in comments) comment.toJson()],
    'plugins': {'request': requestPluginIds, 'response': responsePluginIds},
    if (documentation != null) 'documentation': documentation,
    if (graphqlSchemaUrl.trim().isNotEmpty)
      'graphql_schema_url': graphqlSchemaUrl,
  };

  /// The exact JSON sent to `SendApiRequest`.
  ///
  /// [oauthToken] is the already-exchanged OAuth 2.0 bearer value, and
  /// [contextId] overrides the cookie-jar/collection context (defaults to the
  /// collection id).
  Map<String, dynamic> toSendJson({
    ApiCollection? collection,
    String? oauthToken,
    String? contextId,
    ApiAuth? resolvedAuth,
  }) {
    final effectiveAuth =
        resolvedAuth ?? auth.effective(collection: collection?.auth);
    final headers = [
      for (final header in spec.headers)
        if (header.enabled && header.key.isNotEmpty) header.toWireJson(),
    ];
    void ensureHeader(String name, String value) {
      if (headers.any(
        (header) => _string(header['name']).toLowerCase() == name.toLowerCase(),
      )) {
        return;
      }
      headers.add({'name': name, 'value': value});
    }

    final authorization = oauthToken ?? effectiveAuth.authorizationValue;
    if (authorization != null) ensureHeader('Authorization', authorization);
    final apiKey = effectiveAuth.apiKeyRow;
    if (apiKey != null && effectiveAuth.apiKeyInHeader) {
      ensureHeader(apiKey.$1, apiKey.$2);
    }
    final contentType = spec.body.impliedContentType;
    if (contentType != null) ensureHeader('Content-Type', contentType);

    var url = mergeUrlParams(spec.url, params);
    if (apiKey != null && !effectiveAuth.apiKeyInHeader) {
      final separator = url.contains('?') ? '&' : '?';
      url =
          '$url$separator${_encodeQueryComponent(apiKey.$1)}='
          '${_encodeQueryComponent(apiKey.$2)}';
    }

    final document = <String, dynamic>{
      // GraphQL requests always execute as POST; the method picker is not part
      // of the GraphQL request UI and older/imported drafts may carry another
      // method value.
      'method': spec.body.mode == ApiBodyMode.graphql
          ? 'POST'
          : spec.method.toUpperCase(),
      'url': url,
      'headers': headers,
      'body': spec.body.toWireJson(),
      'settings': spec.settings.toJson(),
    };
    final digest = effectiveAuth.toSendJson();
    if (digest != null) document['auth'] = digest;
    final context = contextId ?? collection?.id;
    if (context != null && context.isNotEmpty) {
      document['context_id'] = context;
    }
    return document;
  }

  /// Variable substitution across method, URL, params, headers, body, auth and
  /// settings. Names stay literal when unresolved so the UI can warn instead
  /// of silently sending an empty value.
  ApiRequest resolveStrings(String Function(String) resolve) {
    final next = copy();
    next.spec = spec.resolveStrings(resolve);
    next.params = [
      for (final param in params)
        ApiKeyValue(
          id: param.id,
          key: resolve(param.key),
          value: resolve(param.value),
          enabled: param.enabled,
        ),
    ];
    next.auth = auth.resolveStrings(resolve);
    return next;
  }

  factory ApiRequest.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final spec = ApiRequestSpec.fromJson(map, warnings: warnings);
    final importedQuery = spec.takeImportedQuery();
    final hasParams = map['params'] is List;
    return ApiRequest(
      id: _nullableString(map['id']),
      name: _string(map['name'], _defaultRequestName(_string(map['url']))),
      spec: spec,
      params: hasParams
          ? [
              for (final param in _list(map['params']))
                if (_map(param).isNotEmpty)
                  ApiKeyValue.fromJson(param, warnings: warnings),
            ]
          : importedQuery,
      auth: map['auth'] == null
          ? ApiAuth()
          : ApiAuth.fromJson(map['auth'], warnings: warnings),
      variables: [
        for (final variable in _list(map['variables']))
          if (_map(variable).isNotEmpty) ApiVariable.fromJson(variable),
      ],
      tests: [
        for (final test in _list(map['tests']))
          if (_map(test).isNotEmpty)
            ApiAssertion.fromJson(test, warnings: warnings),
      ],
      extract: [
        for (final row in _list(map['extract'] ?? map['extractVariables']))
          if (_map(row).isNotEmpty)
            ApiExtraction.fromJson(row, warnings: warnings),
      ],
      comments: _parseComments(map['comments'], warnings),
      requestPluginIds: _parsePluginIds(
        _map(map['plugins'])['request'] ?? map['request_plugins'],
      ),
      responsePluginIds: _parsePluginIds(
        _map(map['plugins'])['response'] ?? map['response_plugins'],
      ),
      documentation: map['documentation'] is Map
          ? _cloneJsonObject(_map(map['documentation']))
          : null,
      graphqlSchemaUrl: _string(
        map['graphql_schema_url'] ?? map['graphqlSchemaUrl'],
      ).trim(),
    );
  }

  /// History rows carry a bare RequestSpec, not a full request node.
  factory ApiRequest.fromSpecJson(String document, {List<String>? warnings}) {
    Object? decoded;
    try {
      decoded = jsonDecode(document);
    } catch (_) {
      warnings?.add('Ignored a history entry with invalid JSON.');
      decoded = const <String, dynamic>{};
    }
    return ApiRequest.fromJson(decoded, warnings: warnings);
  }

  /// Build a draft from a captured exchange. Hop-by-hop and framing headers are
  /// dropped because the API sender recomputes them.
  factory ApiRequest.fromCaptured({
    required String method,
    required String url,
    required Map<String, String> headers,
    Uint8List? bodyBytes,
    String? contentType,
    String? name,
  }) {
    const drop = {
      'host',
      'content-length',
      'connection',
      'keep-alive',
      'proxy-connection',
      'transfer-encoding',
      'upgrade',
      'http2-settings',
      'te',
      'trailer',
    };
    final kept = <ApiKeyValue>[];
    String? resolvedContentType = contentType;
    for (final entry in headers.entries) {
      final lower = entry.key.toLowerCase();
      if (lower.startsWith(':') || drop.contains(lower)) continue;
      if (lower == 'content-type') resolvedContentType ??= entry.value;
      kept.add(ApiKeyValue(key: entry.key, value: entry.value));
    }

    final body = _bodyFromCaptured(bodyBytes, resolvedContentType);
    final (base, query) = splitUrlQuery(url);
    return ApiRequest(
      id: apiNewId('req'),
      name: name?.trim().isNotEmpty == true
          ? name!.trim()
          : _defaultRequestName(url),
      spec: ApiRequestSpec(
        method: method.toUpperCase(),
        url: base,
        headers: kept,
        body: body,
      ),
      params: query,
    );
  }

  static ApiBody _bodyFromCaptured(Uint8List? bytes, String? contentType) {
    if (bytes == null || bytes.isEmpty) return ApiBody();
    final type = (contentType ?? '').toLowerCase();
    final textual =
        type.contains('json') ||
        type.startsWith('text/') ||
        type.contains('xml') ||
        type.contains('x-www-form-urlencoded') ||
        type.contains('javascript');
    if (textual || _isProbablyText(bytes)) {
      final text = utf8.decode(bytes, allowMalformed: true);
      final mode = type.contains('json') ? ApiBodyMode.json : ApiBodyMode.raw;
      return ApiBody(mode: mode, text: text);
    }
    return ApiBody(mode: ApiBodyMode.base64, base64: base64Encode(bytes));
  }

  static bool _isProbablyText(Uint8List bytes) {
    final sample = bytes.length > 512 ? bytes.sublist(0, 512) : bytes;
    for (final byte in sample) {
      if (byte == 0) return false;
    }
    return true;
  }

  static String _defaultRequestName(String url) {
    final trimmed = url.trim();
    if (trimmed.isEmpty) return 'New request';
    final uri = Uri.tryParse(trimmed);
    final path = uri?.path ?? '';
    if (path.isEmpty || path == '/') {
      return uri?.host.isNotEmpty == true ? uri!.host : trimmed;
    }
    final segments = path.split('/').where((part) => part.isNotEmpty);
    return segments.isEmpty ? trimmed : segments.last;
  }
}

class ApiFolder extends ApiItem {
  ApiFolder({String? id, this.name = 'New folder', List<ApiItem>? items})
    : id = id ?? apiNewId('fld'),
      items = items ?? [];

  @override
  final String id;
  @override
  String name;
  List<ApiItem> items;

  @override
  Map<String, dynamic> toJson() => {
    'type': 'folder',
    'id': id,
    'name': name,
    'items': [for (final item in items) item.toJson()],
  };

  factory ApiFolder.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    return ApiFolder(
      id: _nullableString(map['id']),
      name: _string(map['name'], 'Untitled folder'),
      items: [
        for (final item in _list(map['items'])) ?_parseItem(item, warnings),
      ],
    );
  }
}

/// A node in the collection tree.
abstract class ApiItem {
  const ApiItem();

  String get id;
  String get name;
  Map<String, dynamic> toJson();

  bool get isFolder => this is ApiFolder;
  bool get isRequest => this is ApiRequest;
  ApiRequest? get asRequest => this is ApiRequest ? this as ApiRequest : null;
  ApiFolder? get asFolder => this is ApiFolder ? this as ApiFolder : null;
}

ApiItem? _parseItem(Object? raw, List<String>? warnings) {
  final map = _map(raw);
  if (map.isEmpty) {
    warnings?.add('Skipped an empty collection item.');
    return null;
  }
  try {
    final type = _string(map['type']).toLowerCase();
    if (type == 'folder' || map['items'] is List) {
      return ApiFolder.fromJson(map, warnings: warnings);
    }
    return ApiRequest.fromJson(map, warnings: warnings);
  } catch (error) {
    warnings?.add('Skipped an unreadable collection item: $error');
    return null;
  }
}

// ---------------------------------------------------------------------------
// Collection document
// ---------------------------------------------------------------------------

class ApiCollection {
  ApiCollection({
    String? id,
    this.name = 'New collection',
    this.version = apiCollectionVersion,
    List<ApiKeyValue>? variables,
    ApiAuth? auth,
    List<ApiItem>? items,
    this.updatedAtUnixMs = 0,
  }) : id = id ?? apiNewId('col'),
       variables = variables ?? [],
       auth = auth ?? ApiAuth(type: ApiAuthType.session),
       items = items ?? [];

  String id;
  String name;
  final int version;
  List<ApiKeyValue> variables;
  ApiAuth auth;
  List<ApiItem> items;

  /// Daemon-assigned timestamp; not part of the document body.
  int updatedAtUnixMs;

  ApiCollection copy() => ApiCollection(
    id: id,
    name: name,
    version: version,
    variables: [for (final variable in variables) variable.copy()],
    auth: auth.copy(),
    items: [for (final item in items) _copyItem(item)],
    updatedAtUnixMs: updatedAtUnixMs,
  );

  static ApiItem _copyItem(ApiItem item) => switch (item) {
    ApiRequest() => item.copy(),
    ApiFolder() => ApiFolder(
      id: item.id,
      name: item.name,
      items: [for (final child in item.items) _copyItem(child)],
    ),
    _ => item,
  };

  Map<String, dynamic> toJson() => {
    'version': version,
    'id': id,
    'name': name,
    'variables': [for (final variable in variables) variable.toJson()],
    'auth': auth.toJson(),
    'items': [for (final item in items) item.toJson()],
  };

  String toJsonString() => jsonEncode(toJson());

  factory ApiCollection.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final version = _int(map['version'], 1);
    if (version > apiCollectionVersion) {
      warnings?.add(
        'Collection version $version is newer than this app; '
        'unknown fields were dropped.',
      );
    }
    final rawItems = map['items'];
    if (rawItems != null && rawItems is! List) {
      warnings?.add('Collection items were not a list; using an empty tree.');
    }
    final rawAuth = map['auth'];
    final collection = ApiCollection(
      id: _nullableString(map['id']),
      name: _string(map['name'], 'Untitled collection'),
      version: version > 0 ? version : apiCollectionVersion,
      variables: [
        for (final variable in _list(map['variables']))
          if (_map(variable).isNotEmpty)
            ApiKeyValue.fromJson(variable, warnings: warnings),
      ],
      auth: rawAuth == null || (rawAuth is Map && rawAuth.isEmpty)
          ? ApiAuth(type: ApiAuthType.session)
          : ApiAuth.fromJson(rawAuth, warnings: warnings),
      items: [for (final item in _list(rawItems)) ?_parseItem(item, warnings)],
    );
    if (version < 2) {
      // v1 had no explicit "no auth": `none` meant "inherit the collection".
      for (final request in collection.requests) {
        if (request.auth.type == ApiAuthType.none) {
          request.auth.type = ApiAuthType.inherit;
        }
      }
    }
    if (version < 3 && collection.auth.type == ApiAuthType.inherit) {
      // v3 introduces collection sessions: an unconfigured collection-level
      // auth now inherits the collection's active session by default. Explicit
      // `none` and configured auth types are preserved.
      collection.auth = ApiAuth(type: ApiAuthType.session);
    }
    return collection;
  }

  factory ApiCollection.fromJsonString(
    String document, {
    List<String>? warnings,
  }) {
    Object? decoded;
    try {
      decoded = jsonDecode(document);
    } catch (error) {
      warnings?.add('Collection document was not valid JSON: $error');
      return ApiCollection();
    }
    return ApiCollection.fromJson(decoded, warnings: warnings);
  }

  /// Every request in tree order.
  Iterable<ApiRequest> get requests sync* {
    for (final item in _walk(items)) {
      if (item is ApiRequest) yield item;
    }
  }

  static Iterable<ApiItem> _walk(List<ApiItem> items) sync* {
    for (final item in items) {
      yield item;
      if (item is ApiFolder) yield* _walk(item.items);
    }
  }

  ApiItem? findItem(String id, {List<ApiItem>? within}) {
    for (final item in within ?? items) {
      if (item.id == id) return item;
      if (item is ApiFolder) {
        final nested = findItem(id, within: item.items);
        if (nested != null) return nested;
      }
    }
    return null;
  }

  ApiRequest? findRequest(String id) {
    final item = findItem(id);
    return item is ApiRequest ? item : null;
  }

  /// The folder containing [id], or null for a root item.
  ApiFolder? parentFolder(String id, {List<ApiItem>? within}) {
    for (final item in within ?? items) {
      if (item.id == id) return null;
      if (item is ApiFolder) {
        if (item.items.any((child) => child.id == id)) return item;
        final nested = parentFolder(id, within: item.items);
        if (nested != null) return nested;
      }
    }
    return null;
  }

  void addItem(ApiItem item, {String? folderId}) {
    final folder = folderId == null ? null : findItem(folderId)?.asFolder;
    (folder?.items ?? items).add(item);
  }

  /// Replace a request in place, or append it to [folderId]/the root.
  void upsertRequest(ApiRequest request, {String? folderId}) {
    final existing = findRequest(request.id);
    if (existing != null) {
      final parent = parentFolder(request.id);
      final list = parent?.items ?? items;
      final index = list.indexWhere((item) => item.id == request.id);
      if (index >= 0) list[index] = request;
      return;
    }
    addItem(request, folderId: folderId);
  }

  bool removeItem(String id) {
    for (final list in _lists(items)) {
      final index = list.indexWhere((item) => item.id == id);
      if (index >= 0) {
        list.removeAt(index);
        return true;
      }
    }
    return false;
  }

  static Iterable<List<ApiItem>> _lists(List<ApiItem> items) sync* {
    yield items;
    for (final item in items) {
      if (item is ApiFolder) yield* _lists(item.items);
    }
  }

  /// Auth that applies to [request]: `inherit` takes the collection auth and
  /// `none` disables auth for this request.
  ApiAuth authFor(ApiRequest request) =>
      request.auth.effective(collection: auth);
}

// ---------------------------------------------------------------------------
// URL/query helpers
// ---------------------------------------------------------------------------

String _encodeQueryComponent(String value) {
  if (!value.contains('{{')) return Uri.encodeQueryComponent(value);
  // Keep Postman-style {{variables}} readable in the URL.
  return Uri.encodeQueryComponent(value)
      .replaceAll('%7B%7B', '{{')
      .replaceAll('%7D%7D', '}}');
}

/// Split a URL into its query-free base and decoded query rows.
(String, List<ApiKeyValue>) splitUrlQuery(String url) {
  final trimmed = url.trim();
  if (trimmed.isEmpty) return ('', <ApiKeyValue>[]);
  final hash = trimmed.indexOf('#');
  final fragment = hash >= 0 ? trimmed.substring(hash) : '';
  final withoutFragment = hash >= 0 ? trimmed.substring(0, hash) : trimmed;
  final question = withoutFragment.indexOf('?');
  if (question < 0) {
    return (withoutFragment + fragment, <ApiKeyValue>[]);
  }
  final base = withoutFragment.substring(0, question) + fragment;
  final query = withoutFragment.substring(question + 1);
  final params = <ApiKeyValue>[];
  for (final pair in query.split('&')) {
    if (pair.isEmpty) continue;
    final equals = pair.indexOf('=');
    final rawKey = equals < 0 ? pair : pair.substring(0, equals);
    final rawValue = equals < 0 ? '' : pair.substring(equals + 1);
    String decode(String value) {
      try {
        return Uri.decodeQueryComponent(value);
      } catch (_) {
        return value;
      }
    }

    params.add(ApiKeyValue(key: decode(rawKey), value: decode(rawValue)));
  }
  return (base, params);
}

/// Append the enabled [params] to [url], preserving an existing fragment.
String mergeUrlParams(String url, List<ApiKeyValue> params) {
  final enabled = [
    for (final param in params)
      if (param.enabled && param.key.isNotEmpty) param,
  ];
  if (enabled.isEmpty) return url;
  final (base, _) = splitUrlQuery(url);
  final hash = base.indexOf('#');
  final fragment = hash >= 0 ? base.substring(hash) : '';
  final path = hash >= 0 ? base.substring(0, hash) : base;
  final query = enabled
      .map(
        (param) =>
            '${_encodeQueryComponent(param.key)}='
            '${_encodeQueryComponent(param.value)}',
      )
      .join('&');
  return '$path?$query$fragment';
}
