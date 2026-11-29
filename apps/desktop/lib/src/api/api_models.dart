/// API testing client documents.
///
/// The daemon treats collection documents as opaque JSON (it only assigns and
/// retains ids), so every type here owns its own tolerant reader. A malformed
/// item is skipped with a warning instead of failing the whole document.
library;

import 'dart:convert';
import 'dart:typed_data';

/// Current collection document version. Readers accept older documents and
/// keep unknown future versions intact on a best-effort basis.
const int apiCollectionVersion = 1;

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
// Auth
// ---------------------------------------------------------------------------

enum ApiAuthType { none, basic, bearer }

class ApiAuth {
  ApiAuth({
    this.type = ApiAuthType.none,
    this.username = '',
    this.password = '',
    this.token = '',
  });

  ApiAuthType type;
  String username;
  String password;
  String token;

  bool get isConfigured => switch (type) {
    ApiAuthType.basic => username.isNotEmpty || password.isNotEmpty,
    ApiAuthType.bearer => token.isNotEmpty,
    ApiAuthType.none => false,
  };

  ApiAuth copy() =>
      ApiAuth(type: type, username: username, password: password, token: token);

  Map<String, dynamic> toJson() => {
    'type': type.name,
    'username': username,
    'password': password,
    'token': token,
  };

  /// Authorization header value, or null when there is nothing to send.
  String? get authorizationValue => switch (type) {
    ApiAuthType.none => null,
    ApiAuthType.basic =>
      'Basic ${base64Encode(utf8.encode('$username:$password'))}',
    ApiAuthType.bearer => token.isEmpty ? null : 'Bearer $token',
  };

  factory ApiAuth.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final type = _string(map['type']).toLowerCase();
    final parsed = switch (type) {
      '' || 'none' || 'noauth' => ApiAuthType.none,
      'basic' => ApiAuthType.basic,
      'bearer' => ApiAuthType.bearer,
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

    return ApiAuth(
      type: parsed ?? ApiAuthType.none,
      username: field('username'),
      password: field('password'),
      token: field('token'),
    );
  }
}

// ---------------------------------------------------------------------------
// Body and settings
// ---------------------------------------------------------------------------

enum ApiBodyMode { none, raw, json, base64 }

class ApiBody {
  ApiBody({this.mode = ApiBodyMode.none, this.text = '', this.base64 = ''});

  ApiBodyMode mode;
  String text;
  String base64;

  bool get isEmpty => switch (mode) {
    ApiBodyMode.none => true,
    ApiBodyMode.base64 => base64.isEmpty,
    _ => text.isEmpty,
  };

  /// Content type implied by the body mode. Raw bodies rely on the headers the
  /// user (or an import) supplied.
  String? get impliedContentType => switch (mode) {
    ApiBodyMode.json => 'application/json',
    ApiBodyMode.base64 => 'application/octet-stream',
    _ => null,
  };

  ApiBody copy() => ApiBody(mode: mode, text: text, base64: base64);

  Map<String, dynamic> toJson() => {
    'mode': mode.name,
    'text': text,
    'base64': base64,
  };

  /// Bytes for the response viewer or a saved/imported payload.
  Uint8List? toBytes() => switch (mode) {
    ApiBodyMode.none => null,
    ApiBodyMode.base64 => _tryBase64(base64),
    _ => Uint8List.fromList(utf8.encode(text)),
  };

  static Uint8List? _tryBase64(String value) {
    try {
      return base64Decode(value.trim());
    } catch (_) {
      return null;
    }
  }

  factory ApiBody.fromJson(Object? raw, {List<String>? warnings}) {
    final map = _map(raw);
    final modeText = _string(map['mode']).toLowerCase();
    final mode = switch (modeText) {
      '' || 'none' => ApiBodyMode.none,
      'raw' => ApiBodyMode.raw,
      'json' => ApiBodyMode.json,
      'base64' => ApiBodyMode.base64,
      _ => null,
    };
    if (mode == null) {
      warnings?.add('Unsupported body mode "$modeText"; kept as raw.');
    }
    return ApiBody(
      mode: mode ?? ApiBodyMode.raw,
      text: _string(map['text'] ?? map['raw']),
      base64: _string(map['base64']),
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
  });

  int timeoutMs;
  bool followRedirects;
  int maxRedirects;
  String httpVersion;
  bool verifyTls;

  ApiSettings copy() => ApiSettings(
    timeoutMs: timeoutMs,
    followRedirects: followRedirects,
    maxRedirects: maxRedirects,
    httpVersion: httpVersion,
    verifyTls: verifyTls,
  );

  /// The exact RequestSpec settings object.
  Map<String, dynamic> toJson() => {
    'timeout_ms': timeoutMs,
    'follow_redirects': followRedirects,
    'max_redirects': maxRedirects,
    'http_version': httpVersion,
    'verify_tls': verifyTls,
  };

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
    );
  }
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
    'settings': settings.toJson(),
  };

  /// The daemon contract: no UI-only `enabled` flag on headers.
  Map<String, dynamic> toSendJson() => {
    'method': method.toUpperCase(),
    'url': url,
    'headers': [
      for (final header in headers)
        if (header.enabled && header.key.isNotEmpty) header.toWireJson(),
    ],
    'body': body.toJson(),
    'settings': settings.toJson(),
  };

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

/// One request inside a collection (folder or root).
class ApiRequest extends ApiItem {
  ApiRequest({
    String? id,
    this.name = 'New request',
    ApiRequestSpec? spec,
    List<ApiKeyValue>? params,
    ApiAuth? auth,
  }) : id = id ?? apiNewId('req'),
       spec = spec ?? ApiRequestSpec(),
       params = params ?? [],
       auth = auth ?? ApiAuth();

  @override
  final String id;
  @override
  String name;
  ApiRequestSpec spec;

  /// Query rows shown in the Params tab. The URL itself stays query-free so
  /// disabled rows can be toggled without rewriting the URL.
  List<ApiKeyValue> params;
  ApiAuth auth;

  ApiRequest copy() => ApiRequest(
    id: id,
    name: name,
    spec: spec.copy(),
    params: [for (final param in params) param.copy()],
    auth: auth.copy(),
  );

  @override
  Map<String, dynamic> toJson() => {
    'type': 'request',
    'id': id,
    'name': name,
    ...spec.toStorageJson(),
    'params': [for (final param in params) param.toJson()],
    'auth': auth.toJson(),
  };

  /// The exact JSON sent to `SendApiRequest`.
  Map<String, dynamic> toSendJson({ApiCollection? collection}) {
    final effectiveAuth = auth.type == ApiAuthType.none
        ? (collection?.auth ?? auth)
        : auth;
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

    final authorization = effectiveAuth.authorizationValue;
    if (authorization != null) ensureHeader('Authorization', authorization);
    final contentType = spec.body.impliedContentType;
    if (contentType != null) ensureHeader('Content-Type', contentType);

    return {
      'method': spec.method.toUpperCase(),
      'url': mergeUrlParams(spec.url, params),
      'headers': headers,
      'body': spec.body.toJson(),
      'settings': spec.settings.toJson(),
    };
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
      auth: ApiAuth.fromJson(map['auth'], warnings: warnings),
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
       auth = auth ?? ApiAuth(),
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
    final version = _int(map['version'], apiCollectionVersion);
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
    return ApiCollection(
      id: _nullableString(map['id']),
      name: _string(map['name'], 'Untitled collection'),
      version: version > 0 ? version : apiCollectionVersion,
      variables: [
        for (final variable in _list(map['variables']))
          if (_map(variable).isNotEmpty)
            ApiKeyValue.fromJson(variable, warnings: warnings),
      ],
      auth: ApiAuth.fromJson(map['auth'], warnings: warnings),
      items: [for (final item in _list(rawItems)) ?_parseItem(item, warnings)],
    );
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

  /// Auth that applies to [request] (`none` requests inherit the collection).
  ApiAuth authFor(ApiRequest request) =>
      request.auth.type == ApiAuthType.none ? auth : request.auth;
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
