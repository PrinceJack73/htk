/// Insomnia v4 export import.
///
/// The importer is deliberately forgiving: every resource is parsed
/// independently, and any unsupported resource, field or body mode becomes a
/// warning instead of failing the whole export. Only a document that is not a
/// usable v4 export throws [FormatException].
library;

import 'dart:convert';

import 'api_models.dart';

/// Collection name used when the caller does not supply one.
const String defaultInsomniaCollectionName = 'Imported Insomnia collection';

class InsomniaImportResult {
  InsomniaImportResult({required this.collection, List<String>? warnings})
    : warnings = warnings ?? [];

  final ApiCollection collection;
  final List<String> warnings;
}

/// Parse an Insomnia v4 export (`_type: "export"`, `resources: [...]`).
InsomniaImportResult importInsomniaExport(
  String document, {
  String fallbackName = defaultInsomniaCollectionName,
}) {
  final warnings = <String>[];
  Object? decoded;
  try {
    decoded = jsonDecode(document);
  } catch (error) {
    throw FormatException('Insomnia export is not valid JSON: $error');
  }
  if (decoded is! Map) {
    throw const FormatException('Insomnia export must be a JSON object.');
  }
  final root = Map<String, dynamic>.from(decoded);
  final rawType = _string(root['_type']).trim().toLowerCase();
  if (rawType.isNotEmpty && rawType != 'export') {
    throw FormatException(
      'Document is not an Insomnia export (expected "_type": "export", '
      'found "$rawType").',
    );
  }
  final rawResources = root['resources'];
  if (rawResources is! List) {
    throw const FormatException(
      'Document is not an Insomnia v4 export (missing resources list).',
    );
  }
  final exportFormat = root['__export_format'];
  if (exportFormat is num && exportFormat.toInt() != 4) {
    warnings.add(
      'Insomnia export format ${exportFormat.toInt()} was imported '
      'best-effort; format 4 is supported.',
    );
  }

  final resources = <Map<String, dynamic>>[
    for (final resource in rawResources)
      if (_map(resource).isNotEmpty) _map(resource),
  ];
  if (resources.isEmpty) {
    throw const FormatException(
      'The Insomnia export contains no resources to import.',
    );
  }

  const handledTypes = {'workspace', 'environment', 'request', 'request_group'};
  for (final resource in resources) {
    final type = _type(resource);
    if (type.isEmpty || handledTypes.contains(type)) continue;
    warnings.add('Skipped unsupported Insomnia resource type "$type".');
  }

  final byId = <String, Map<String, dynamic>>{};
  for (final resource in resources) {
    final id = _string(resource['_id']).trim();
    if (id.isNotEmpty) byId[id] = resource;
  }

  final workspaces = [
    for (final resource in resources)
      if (_type(resource) == 'workspace') resource,
  ];
  if (workspaces.length > 1) {
    warnings.add(
      'The export contains ${workspaces.length} workspaces; all requests were '
      'merged into one collection.',
    );
  }
  final workspace = workspaces.isEmpty ? null : workspaces.first;
  final workspaceId = _string(workspace?['_id']).trim();
  final workspaceName = _string(workspace?['name']).trim();
  final name = fallbackName.trim().isEmpty
      ? defaultInsomniaCollectionName
      : fallbackName.trim();

  // Environment resources attached to the workspace become collection
  // variables. Sub-environments are alternatives, not overlays, so only the
  // base environment is imported.
  final environments = [
    for (final resource in resources)
      if (_type(resource) == 'environment') resource,
  ];
  final baseEnvironments = [
    for (final environment in environments)
      if (_string(environment['parentId']) == workspaceId) environment,
  ];
  final environment = baseEnvironments.isNotEmpty
      ? baseEnvironments.first
      : (environments.isEmpty ? null : environments.first);
  if (baseEnvironments.length > 1) {
    warnings.add(
      'The export contains ${baseEnvironments.length} base environments; '
      'only "${_string(baseEnvironments.first['name']).trim()}" was imported.',
    );
  } else if (baseEnvironments.isEmpty && environments.isNotEmpty) {
    warnings.add(
      'No base environment was found; variables from '
      '"${_string(environments.first['name']).trim()}" were imported instead.',
    );
  }
  final variables = _environmentVariables(environment, warnings);

  final sortedChildren = _childrenByParent(
    resources,
    byId,
    workspaceId,
    warnings,
  );

  final collection = ApiCollection(
    name: workspaceName.isEmpty ? name : workspaceName,
    variables: variables,
    items: _buildTree(workspaceId, sortedChildren, warnings),
  );

  final importedRequests = collection.requests.length;
  if (importedRequests == 0) {
    warnings.add('The Insomnia export contains no HTTP requests.');
  }
  return InsomniaImportResult(collection: collection, warnings: warnings);
}

/// True when [source] looks like pasted Insomnia JSON rather than a file path.
bool looksLikeInsomniaExport(String source) {
  final trimmed = source.trimLeft();
  if (trimmed.startsWith('{')) return true;
  return trimmed.contains('"resources"') && trimmed.contains('"_type"');
}

Map<String, List<Map<String, dynamic>>> _childrenByParent(
  List<Map<String, dynamic>> resources,
  Map<String, Map<String, dynamic>> byId,
  String workspaceId,
  List<String> warnings,
) {
  final children = <String, List<Map<String, dynamic>>>{};
  for (var index = 0; index < resources.length; index++) {
    final resource = resources[index];
    final type = _type(resource);
    if (type != 'request' && type != 'request_group') continue;
    final id = _string(resource['_id']).trim();
    if (id.isNotEmpty && id == workspaceId) continue;
    var parentId = _string(resource['parentId']).trim();
    final parent = byId[parentId];
    if (parent == null ||
        (_type(parent) != 'workspace' && _type(parent) != 'request_group')) {
      if (parentId.isNotEmpty) {
        warnings.add(
          'Moved an Insomnia ${type == 'request' ? 'request' : 'request group'} '
          'with an unknown parent "$parentId" to the collection root.',
        );
      }
      parentId = workspaceId;
    } else if (_type(parent) == 'workspace' && parentId != workspaceId) {
      // A multi-workspace export is merged into the first workspace.
      parentId = workspaceId;
    }
    children.putIfAbsent(parentId, () => []).add({
      ...resource,
      r'$insomniaIndex': index,
    });
  }
  for (final list in children.values) {
    list.sort((a, b) {
      final aSort = _num(a['metaSortKey']);
      final bSort = _num(b['metaSortKey']);
      if (aSort != null && bSort != null && aSort != bSort) {
        return aSort.compareTo(bSort);
      }
      if (aSort != null && bSort == null) return -1;
      if (aSort == null && bSort != null) return 1;
      final aIndex = _num(a[r'$insomniaIndex']) ?? 0;
      final bIndex = _num(b[r'$insomniaIndex']) ?? 0;
      return aIndex.compareTo(bIndex);
    });
  }
  return children;
}

List<ApiItem> _buildTree(
  String parentId,
  Map<String, List<Map<String, dynamic>>> children,
  List<String> warnings, {
  Set<String>? visiting,
}) {
  final items = <ApiItem>[];
  final seen = visiting ?? <String>{};
  for (final resource in children[parentId] ?? const <Map<String, dynamic>>[]) {
    final type = _type(resource);
    final id = _string(resource['_id']).trim();
    final resourceName = _string(resource['name']).trim();
    if (type == 'request_group') {
      if (id.isNotEmpty && !seen.add(id)) {
        warnings.add('Skipped a cyclic Insomnia request group "$id".');
        continue;
      }
      items.add(
        ApiFolder(
          id: id.isEmpty ? null : id,
          name: resourceName.isEmpty ? 'Untitled folder' : resourceName,
          items: _buildTree(id, children, warnings, visiting: seen),
        ),
      );
      if (id.isNotEmpty) seen.remove(id);
      continue;
    }
    try {
      items.add(_parseRequest(resource, warnings));
    } catch (error) {
      warnings.add(
        'Skipped an unreadable Insomnia request'
        '${resourceName.isEmpty ? '' : ' "$resourceName"'}: $error',
      );
    }
  }
  return items;
}

ApiRequest _parseRequest(Map<String, dynamic> resource, List<String> warnings) {
  final name = _string(resource['name']).trim();
  final method = _string(resource['method'], 'GET').trim().toUpperCase();
  final (base, inlineQuery) = splitUrlQuery(
    _translateTemplate(_string(resource['url']), warnings),
  );
  if (base.trim().isEmpty) {
    warnings.add('An Insomnia request has no URL.');
  }

  final params = <ApiKeyValue>[...inlineQuery];
  for (final raw in _list(resource['parameters'])) {
    final row = _map(raw);
    if (row.isEmpty) continue;
    final key = _string(row['name'] ?? row['key']).trim();
    if (key.isEmpty) continue;
    final param = ApiKeyValue(
      key: key,
      value: _translateTemplate(_string(row['value']), warnings),
      enabled: !_bool(row['disabled'], false),
    );
    if (!params.any(
      (existing) => existing.key == param.key && existing.value == param.value,
    )) {
      params.add(param);
    }
  }

  final headers = <ApiKeyValue>[];
  for (final raw in _list(resource['headers'])) {
    final row = _map(raw);
    if (row.isEmpty) continue;
    final key = _string(row['name'] ?? row['key']).trim();
    if (key.isEmpty) continue;
    headers.add(
      ApiKeyValue(
        key: key,
        value: _translateTemplate(_string(row['value']), warnings),
        enabled: !_bool(row['disabled'], false),
      ),
    );
  }

  final body = _parseBody(resource['body'], headers, warnings);
  final auth = _parseAuth(resource['authentication'], warnings);
  final settings = _parseSettings(resource['setting'], warnings);

  return ApiRequest(
    id: _string(resource['_id']).trim().isEmpty
        ? null
        : _string(resource['_id']).trim(),
    name: name.isEmpty ? _fallbackName(base) : name,
    spec: ApiRequestSpec(
      method: method.isEmpty ? 'GET' : method,
      url: base,
      headers: headers,
      body: body,
      settings: settings,
    ),
    params: params,
    auth: auth,
  );
}

ApiBody _parseBody(
  Object? raw,
  List<ApiKeyValue> headers,
  List<String> warnings,
) {
  final map = _map(raw);
  if (map.isEmpty) return ApiBody();
  final mime = _string(map['mimeType'] ?? map['mime']).trim().toLowerCase();
  final text = _translateTemplate(_string(map['text']), warnings);
  final params = [
    for (final raw in _list(map['params']))
      if (_map(raw).isNotEmpty) _map(raw),
  ];
  if (mime.isEmpty && text.trim().isEmpty && params.isEmpty) {
    return ApiBody();
  }
  if (mime.contains('graphql')) {
    final variables = map['graphqlVariables'] ?? map['variables'];
    final variablesText = variables is String
        ? variables
        : (variables == null
              ? ''
              : const JsonEncoder.withIndent('  ').convert(variables));
    _ensureHeader(headers, 'Content-Type', 'application/json');
    return ApiBody(
      mode: ApiBodyMode.graphql,
      text: text,
      graphqlVariables: variablesText,
    );
  }
  if (mime.contains('x-www-form-urlencoded')) {
    final fields = <String>[];
    for (final field in params) {
      if (_bool(field['disabled'], false)) continue;
      final key = _string(field['name'] ?? field['key']);
      if (key.isEmpty) continue;
      fields.add(
        '${Uri.encodeQueryComponent(key)}='
        '${Uri.encodeQueryComponent(_string(field['value']))}',
      );
    }
    _ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    return ApiBody(
      mode: ApiBodyMode.raw,
      text: fields.isEmpty ? text : fields.join('&'),
    );
  }
  if (mime.contains('multipart/form-data')) {
    final fields = <ApiMultipartField>[];
    for (final field in params) {
      final key = _string(field['name'] ?? field['key']).trim();
      if (key.isEmpty) continue;
      final type = _string(field['type'], 'text').trim().toLowerCase();
      final isFile = type == 'file';
      fields.add(
        ApiMultipartField(
          name: key,
          value: isFile ? '' : _string(field['value']),
          path: isFile
              ? _string(
                  field['fileName'] ?? field['filename'] ?? field['value'],
                )
              : '',
          filename: isFile ? _string(field['filename']) : '',
          contentType: _string(field['contentType']),
          isFile: isFile,
          enabled: !_bool(field['disabled'], false),
        ),
      );
    }
    return ApiBody(mode: ApiBodyMode.multipart, multipart: fields);
  }
  if (mime.contains('json')) {
    _ensureHeader(headers, 'Content-Type', 'application/json');
    return ApiBody(mode: ApiBodyMode.json, text: text);
  }
  if (mime.contains('octet-stream') || mime.contains('pdf')) {
    warnings.add(
      'Skipped a binary file body: Insomnia stores only a local path and the '
      'file is not read during import.',
    );
    return ApiBody();
  }
  if (mime.startsWith('text/') ||
      mime.contains('xml') ||
      mime.contains('javascript') ||
      mime.contains('yaml')) {
    _ensureHeader(headers, 'Content-Type', mime);
    return ApiBody(mode: ApiBodyMode.raw, text: text);
  }
  if (mime.isEmpty && text.isNotEmpty) {
    return ApiBody(mode: ApiBodyMode.raw, text: text);
  }
  if (text.isEmpty && params.isEmpty) return ApiBody();
  warnings.add(
    'Unsupported Insomnia body type "${mime.isEmpty ? 'unknown' : mime}"; '
    'kept as raw text.',
  );
  if (mime.isNotEmpty) _ensureHeader(headers, 'Content-Type', mime);
  return ApiBody(mode: ApiBodyMode.raw, text: text);
}

ApiAuth _parseAuth(Object? raw, List<String> warnings) {
  final map = _map(raw);
  String text(Object? value) => _translateTemplate(_string(value), warnings);
  if (map.isEmpty) return ApiAuth(type: ApiAuthType.none);
  if (_bool(map['disabled'], false)) {
    return ApiAuth(type: ApiAuthType.none);
  }
  final type = _string(map['type']).trim().toLowerCase();
  switch (type) {
    case '':
    case 'none':
    case 'noauth':
      return ApiAuth(type: ApiAuthType.none);
    case 'bearer':
      final prefix = _string(map['prefix'], 'Bearer').trim();
      if (prefix.isNotEmpty && prefix.toLowerCase() != 'bearer') {
        warnings.add(
          'Insomnia bearer auth prefix "$prefix" is not supported; the token '
          'is stored as Bearer auth.',
        );
      }
      return ApiAuth(
        type: ApiAuthType.bearer,
        token: text(map['token'] ?? map['accessToken']),
      );
    case 'basic':
      return ApiAuth(
        type: ApiAuthType.basic,
        username: text(map['username']),
        password: text(map['password']),
      );
    case 'apikey':
      final location = _string(map['in'] ?? map['addTo']).trim().toLowerCase();
      return ApiAuth(
        type: ApiAuthType.apiKey,
        apiKeyName: text(map['key'] ?? map['name']).trim(),
        apiKeyValue: text(map['value']),
        apiKeyInHeader: location != 'query' && location != 'querystring',
      );
    case 'digest':
      return ApiAuth(
        type: ApiAuthType.digest,
        username: text(map['username']),
        password: text(map['password']),
      );
    case 'oauth2':
    case 'oauth':
      final grant = _string(map['grantType'] ?? map['grant_type'])
          .trim()
          .toLowerCase()
          .replaceAll('_', '');
      if (grant.contains('authorizationcode')) {
        warnings.add(
          'Insomnia OAuth 2 authorization-code flow is not supported; client '
          'details were imported as a client-credentials grant.',
        );
      }
      final tokenUrl = text(
        map['accessTokenUrl'] ?? map['tokenUrl'] ?? map['authorizationUrl'],
      );
      if (tokenUrl.isEmpty) {
        warnings.add(
          'Insomnia OAuth 2 auth has no token URL; the request auth is '
          'unconfigured.',
        );
      }
      return ApiAuth(
        type: ApiAuthType.oauth2,
        oauthTokenUrl: tokenUrl,
        oauthClientId: text(map['clientId']),
        oauthClientSecret: text(map['clientSecret']),
        oauthScope: text(map['scope']),
        oauthGrant: switch (grant) {
          'password' => ApiOAuth2Grant.password,
          'refreshtoken' => ApiOAuth2Grant.refreshToken,
          _ => ApiOAuth2Grant.clientCredentials,
        },
        oauthRefreshToken: text(map['refreshToken']),
      );
    default:
      warnings.add(
        'Unsupported Insomnia auth type "$type"; the request was imported '
        'without auth.',
      );
      return ApiAuth(type: ApiAuthType.none);
  }
}

ApiSettings _parseSettings(Object? raw, List<String> warnings) {
  final map = _map(raw);
  final settings = ApiSettings();
  if (map.isEmpty) return settings;
  if (map['followRedirects'] is bool) {
    settings.followRedirects = map['followRedirects'] as bool;
  }
  if (map['maxRedirects'] is num) {
    settings.maxRedirects = (map['maxRedirects'] as num).toInt().clamp(0, 50);
  }
  if (map['timeout'] is num) {
    final timeout = (map['timeout'] as num).toInt();
    if (timeout > 0) settings.timeoutMs = timeout.clamp(1, 600000);
  }
  if (map['validateCertificate'] is bool) {
    settings.verifyTls = map['validateCertificate'] as bool;
  }
  if (map['disableCookies'] is bool) {
    settings.cookies = !(map['disableCookies'] as bool);
  }
  final version = _string(map['httpVersion'] ?? map['http_version'])
      .trim()
      .toLowerCase();
  if (version.isNotEmpty) {
    settings.httpVersion = switch (version) {
      'http/1.1' || 'http/1' || 'h1' || '1.1' => 'h1',
      'http/2' || 'http/2.0' || 'h2' || '2' || '2.0' => 'h2',
      'http/3' || 'h3' || '3' => 'h3',
      _ => 'auto',
    };
    if (settings.httpVersion == 'auto') {
      warnings.add('Unsupported Insomnia HTTP version "$version"; using auto.');
    }
  }
  return settings;
}

List<ApiKeyValue> _environmentVariables(
  Map<String, dynamic>? environment,
  List<String> warnings,
) {
  if (environment == null) return <ApiKeyValue>[];
  final data = _map(environment['data']);
  final variables = <ApiKeyValue>[];
  for (final entry in data.entries) {
    final key = entry.key.trim();
    if (key.isEmpty) continue;
    final value = entry.value;
    if (value is Map || value is List) {
      warnings.add(
        'Skipped Insomnia environment variable "$key": nested values are not '
        'supported.',
      );
      continue;
    }
    var text = value == null ? '' : '$value';
    if (_looksSecret(key) && text.isNotEmpty) {
      warnings.add(
        'Omitted the value of secret-like environment variable "$key"; enter '
        'it in the collection variables before sending.',
      );
      text = '';
    }
    variables.add(
      ApiKeyValue(key: key, value: _translateTemplate(text, warnings)),
    );
  }
  return variables;
}

final RegExp _insomniaVariable = RegExp(
  r'\{\{\s*_\s*\.\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}',
);
final RegExp _plainVariable = RegExp(
  r'\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}',
);
final RegExp _literalTag = RegExp(r"\{\{\s*'([^']*)'\s*\}\}");
final RegExp _insomniaTag = RegExp(r'\{%.*?%\}', dotAll: true);
final RegExp _secretName = RegExp(
  r'(pass(word)?|secret|token|api[_-]?key|private[_-]?key|auth|credential|'
  r'session|cookie|bearer|access[_-]?key)',
  caseSensitive: false,
);

bool _looksSecret(String name) => _secretName.hasMatch(name);

String _translateTemplate(String value, List<String> warnings) {
  if (value.isEmpty) return value;
  var text = value;
  if (_insomniaTag.hasMatch(text)) {
    warnings.add('Dropped an Insomnia template tag from a request field.');
    text = text.replaceAll(_insomniaTag, '');
  }
  text = text.replaceAllMapped(_literalTag, (match) => match.group(1) ?? '');
  text = text.replaceAllMapped(
    _insomniaVariable,
    (match) => '{{${match.group(1)}}}',
  );
  text = text.replaceAllMapped(
    _plainVariable,
    (match) => '{{${match.group(1)}}}',
  );
  return text;
}

void _ensureHeader(List<ApiKeyValue> headers, String name, String value) {
  if (headers.any((header) => header.key.toLowerCase() == name.toLowerCase())) {
    return;
  }
  headers.add(ApiKeyValue(key: name, value: value));
}

String _fallbackName(String url) {
  final uri = Uri.tryParse(url);
  final path = uri?.path ?? '';
  final segments = path.split('/').where((part) => part.isNotEmpty);
  if (segments.isNotEmpty) return segments.last;
  if (uri?.host.isNotEmpty == true) return uri!.host;
  return url.isEmpty ? 'New request' : url;
}

String _type(Map<String, dynamic> resource) =>
    _string(resource['_type']).trim().toLowerCase();

String _string(Object? value, [String fallback = '']) =>
    value is String ? value : (value == null ? fallback : '$value');

Map<String, dynamic> _map(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) return Map<String, dynamic>.from(value);
  return const {};
}

List<dynamic> _list(Object? value) => value is List ? value : const [];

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

num? _num(Object? value) {
  if (value is num) return value;
  if (value is String) return num.tryParse(value.trim());
  return null;
}
