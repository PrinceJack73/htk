/// Requestly API Client export import.
///
/// Supports the current v1.1.0 envelope (`meta`, `records`, `environments`,
/// `packages`) and the legacy v1.0.0 envelope (`schema_version`, `records`).
/// HTTP and GraphQL API requests are imported into one or more [ApiCollection]
/// trees; nested collections become folders. Unsupported request types,
/// examples, scripts, environments and packages become warnings instead of
/// failing the whole import.
library;

import 'dart:convert';

import 'api_models.dart';

/// Collection name used when the caller does not supply one.
const String defaultRequestlyCollectionName = 'Imported Requestly collections';

const int _maxRecords = 5000;
const int _maxRequests = 5000;

class RequestlyImportResult {
  RequestlyImportResult({required this.collections, List<String>? warnings})
    : warnings = warnings ?? [];

  final List<ApiCollection> collections;
  final List<String> warnings;

  int get requestCount => collections.fold(
    0,
    (count, collection) => count + collection.requests.length,
  );
}

/// True when [source] is a Requestly API Client export. Never throws.
bool looksLikeRequestlyDocument(String source) {
  try {
    final normalized = source.replaceFirst('\uFEFF', '').trim();
    if (normalized.isEmpty) return false;
    Object? decoded;
    try {
      decoded = jsonDecode(normalized);
    } catch (_) {
      return false;
    }
    if (decoded is! Map) return false;
    final root = _map(decoded);
    if (root['records'] is! List) return false;
    final meta = root['meta'];
    if (meta is Map) {
      if (_isSupportedMetaVersion(_map(meta)['version'])) return true;
    }
    final schema = root['schema_version'];
    return schema is String && schema.trim() == '1.0.0';
  } catch (_) {
    return false;
  }
}

bool _isSupportedMetaVersion(Object? raw) {
  if (raw is num) return raw == 1;
  if (raw is String) {
    final text = raw.trim();
    return text == '1.1.0' || text == '1' || text == '1.0.0';
  }
  return false;
}

/// Parse a Requestly v1.1.0 or legacy v1.0.0 export into collections.
RequestlyImportResult importRequestly(
  String document, {
  String fallbackName = defaultRequestlyCollectionName,
}) {
  final normalized = document.replaceFirst('\uFEFF', '');
  if (normalized.trim().isEmpty) {
    throw const FormatException('The Requestly export is empty.');
  }
  Object? decoded;
  try {
    decoded = jsonDecode(normalized);
  } catch (error) {
    throw FormatException('Requestly export is not valid JSON: $error');
  }
  if (decoded is! Map) {
    throw const FormatException('Requestly export must be a JSON object.');
  }
  final root = _map(decoded);
  final warnings = <String>[];

  final hasMeta = root.containsKey('meta');
  final metaRaw = root['meta'];
  final schemaRaw = root['schema_version'];
  final schemaText = schemaRaw is String ? schemaRaw.trim() : '';
  bool legacy;
  if (hasMeta) {
    if (metaRaw is! Map) {
      throw const FormatException(
        'Requestly export has an invalid "meta" block.',
      );
    }
    final version = _map(metaRaw)['version'];
    if (version is num && version == 1) {
      legacy = false;
    } else if (version is String) {
      final text = version.trim();
      if (text == '1.1.0' || text == '1') {
        legacy = false;
      } else if (text == '1.0.0') {
        legacy = true;
      } else {
        throw FormatException(
          'Unsupported Requestly export version "$text". '
          'Only 1.1.0 and 1.0.0 exports are supported.',
        );
      }
    } else {
      throw FormatException(
        'Unsupported Requestly export version "${version ?? ''}". '
        'Only 1.1.0 and 1.0.0 exports are supported.',
      );
    }
  } else {
    if (schemaText.isNotEmpty && schemaText != '1.0.0') {
      throw FormatException(
        'Unsupported Requestly export version "$schemaText". '
        'Only 1.1.0 and 1.0.0 exports are supported.',
      );
    }
    if (schemaText != '1.0.0') {
      throw const FormatException(
        'Document is not a Requestly export (missing meta or '
        'schema_version "1.0.0").',
      );
    }
    legacy = true;
  }

  final rawRecords = root['records'];
  if (rawRecords is! List) {
    throw const FormatException('Requestly export is missing a records list.');
  }
  if (rawRecords.isEmpty) {
    throw const FormatException(
      'The Requestly export contains no records to import.',
    );
  }

  var sourceRecords = rawRecords;
  if (rawRecords.length > _maxRecords) {
    warnings.add(
      'Requestly export was truncated to the first $_maxRecords records.',
    );
    sourceRecords = rawRecords.sublist(0, _maxRecords);
  }

  final records = <Map<String, dynamic>>[];
  var malformedRecords = 0;
  for (final raw in sourceRecords) {
    if (raw is Map) {
      records.add(_map(raw));
    } else {
      malformedRecords++;
    }
  }

  final byId = <String, Map<String, dynamic>>{};
  for (final record in records) {
    final id = _stringify(record['id']).trim();
    if (id.isNotEmpty) byId.putIfAbsent(id, () => record);
  }
  final activeRecords = [
    for (final record in records)
      if (!_isDeleted(record, byId)) record,
  ];

  var exampleCount = 0;
  final nodesByKey = <String, _CollectionNode>{};
  final orderedNodes = <_CollectionNode>[];
  final nodeByRecord = Map<Map<String, dynamic>, _CollectionNode>.identity();
  var anonymousCollections = 0;

  for (final record in activeRecords) {
    final type = _stringify(record['type']).trim().toLowerCase();
    if (type == 'example' || type == 'example_api') {
      exampleCount++;
      continue;
    }
    if (type != 'collection') continue;
    final id = _stringify(record['id']).trim();
    var key = id.isNotEmpty
        ? id
        : '__requestly_collection_${anonymousCollections++}';
    if (id.isNotEmpty && nodesByKey.containsKey(key)) {
      key = '${id}__requestly_dup_${anonymousCollections++}';
    }
    final name = _stringify(record['name']).trim();
    final node = _CollectionNode(key: key, id: id, name: name, record: record);
    nodesByKey[key] = node;
    orderedNodes.add(node);
    nodeByRecord[record] = node;
  }

  // Resolve parent collection links. Recursive only through collection records;
  // APIs referencing anything else are handled as orphans later.
  for (final node in orderedNodes) {
    final record = node.record;
    String? candidate;
    if (legacy) {
      final collectionId = _stringify(record['collectionId']).trim();
      final parentId = _stringify(record['parentId']).trim();
      if (collectionId.isNotEmpty && nodesByKey.containsKey(collectionId)) {
        candidate = collectionId;
      } else if (parentId.isNotEmpty && nodesByKey.containsKey(parentId)) {
        candidate = parentId;
      }
    } else {
      final parentId = _stringify(record['parentId']).trim();
      if (parentId.isNotEmpty && nodesByKey.containsKey(parentId)) {
        candidate = parentId;
      }
    }
    if (candidate != null && nodesByKey.containsKey(candidate)) {
      node.parentKey = candidate;
    }
  }

  // Break collection parent cycles deterministically and move the detached
  // collection (and its subtree) to the root.
  for (final node in orderedNodes) {
    var guard = 0;
    while (guard <= orderedNodes.length) {
      final path = <String>[];
      final positions = <String, int>{};
      var currentKey = node.key;
      String? repeated;
      while (true) {
        final position = positions[currentKey];
        if (position != null) {
          repeated = currentKey;
          break;
        }
        positions[currentKey] = path.length;
        path.add(currentKey);
        final current = nodesByKey[currentKey];
        final parent = current?.parentKey;
        if (parent == null) break;
        currentKey = parent;
      }
      if (repeated == null) break;
      final start = positions[repeated]!;
      final detachKey = path[start];
      final detachNode = nodesByKey[detachKey];
      if (detachNode == null) break;
      detachNode.parentKey = null;
      final displayName = detachNode.name.isEmpty
          ? 'Untitled collection'
          : detachNode.name;
      warnings.add(
        'Moved cyclic Requestly collection "$displayName" to the root.',
      );
      guard++;
    }
  }

  var scriptCount = 0;
  final unsupportedTypes = <String, int>{};
  var acceptedRequests = 0;
  var truncatedRequests = false;
  final orphanRequests = <ApiRequest>[];

  for (final record in activeRecords) {
    final recordType = _stringify(record['type']).trim().toLowerCase();
    if (recordType == 'example' || recordType == 'example_api') continue;
    if (recordType == 'collection') {
      final data = _map(record['data']);
      if (_hasScripts(data['scripts']) || _hasScripts(record['scripts'])) {
        scriptCount++;
      }
      final node = nodeByRecord[record];
      if (node != null && node.parentKey != null) {
        final parent = nodesByKey[node.parentKey!];
        parent?.children.add(_CollectionRef(node.key));
      }
      continue;
    }
    if (recordType != 'api') {
      malformedRecords++;
      continue;
    }
    final dataRaw = record['data'];
    if (dataRaw is! Map) {
      malformedRecords++;
      continue;
    }
    final data = _map(dataRaw);
    if (_hasScripts(data['scripts']) || _hasScripts(record['scripts'])) {
      scriptCount++;
    }
    final dataTypeRaw = _stringify(data['type']).trim();
    final dataType = dataTypeRaw.toLowerCase();
    final isHttp = dataType == 'http' || (legacy && dataType.isEmpty);
    final isGraphql = dataType == 'graphql';
    if (!isHttp && !isGraphql) {
      if (dataType.isEmpty) {
        malformedRecords++;
      } else {
        final label = _unsupportedTypeLabel(dataType);
        unsupportedTypes[label] = (unsupportedTypes[label] ?? 0) + 1;
      }
      continue;
    }

    if (acceptedRequests >= _maxRequests) {
      truncatedRequests = true;
      continue;
    }

    try {
      final ApiRequest request = isGraphql
          ? _parseGraphqlApi(record, data, legacy, warnings)
          : _parseHttpApi(record, data, legacy, warnings);
      acceptedRequests++;
      final targetKey = _apiTargetKey(record, nodesByKey, legacy);
      if (targetKey != null) {
        nodesByKey[targetKey]!.children.add(request);
      } else {
        orphanRequests.add(request);
      }
    } catch (_) {
      malformedRecords++;
    }
  }

  List<ApiItem> buildItems(String nodeKey) {
    final node = nodesByKey[nodeKey];
    if (node == null) return const [];
    final items = <ApiItem>[];
    for (final child in node.children) {
      if (child is _CollectionRef) {
        final folder = nodesByKey[child.key];
        if (folder == null) continue;
        items.add(
          ApiFolder(
            id: folder.id.isEmpty ? null : folder.id,
            name: folder.name.isEmpty ? 'Untitled folder' : folder.name,
            items: buildItems(child.key),
          ),
        );
      } else if (child is ApiRequest) {
        items.add(child);
      }
    }
    return items;
  }

  final collections = <ApiCollection>[];
  for (final node in orderedNodes) {
    if (node.parentKey != null) continue;
    final data = _map(node.record['data']);
    final auth = _parseAuth(data['auth'], warnings);
    final variables = _collectionVariables(data['variables']);
    collections.add(
      ApiCollection(
        id: node.id.isEmpty ? null : node.id,
        name: node.name.isEmpty ? 'Untitled collection' : node.name,
        variables: variables,
        auth: auth,
        items: buildItems(node.key),
      ),
    );
  }

  final fallback = fallbackName.trim().isEmpty
      ? defaultRequestlyCollectionName
      : fallbackName.trim();
  if (orphanRequests.isNotEmpty) {
    final count = orphanRequests.length;
    warnings.add(
      '$count Requestly ${count == 1 ? 'request had' : 'requests had'} no '
      'collection parent and ${count == 1 ? 'was' : 'were'} placed in '
      '"$fallback".',
    );
    collections.add(
      ApiCollection(name: fallback, items: orphanRequests, auth: ApiAuth()),
    );
  }

  if (exampleCount > 0) {
    warnings.add('$exampleCount saved Requestly examples were skipped.');
  }
  if (scriptCount > 0) {
    warnings.add(
      '$scriptCount Requestly request/collection scripts were not imported.',
    );
  }
  for (final entry in unsupportedTypes.entries) {
    final count = entry.value;
    warnings.add(
      '$count Requestly ${entry.key} '
      '${count == 1 ? 'request was' : 'requests were'} skipped: '
      'only HTTP and GraphQL requests are supported.',
    );
  }
  final environments = root['environments'];
  if (environments is List && environments.isNotEmpty) {
    warnings.add(
      '${environments.length} Requestly environments were not imported; '
      're-create them in Environments.',
    );
  }
  final packages = root['packages'];
  if (packages is List && packages.isNotEmpty) {
    warnings.add('${packages.length} Requestly packages were not imported.');
  }
  if (malformedRecords > 0) {
    warnings.add(
      'Skipped $malformedRecords malformed Requestly '
      '${malformedRecords == 1 ? 'record' : 'records'}.',
    );
  }
  if (truncatedRequests) {
    warnings.add(
      'Requestly export was truncated to the first $_maxRequests requests.',
    );
  }

  final requestCount = collections.fold<int>(
    0,
    (count, collection) => count + collection.requests.length,
  );
  if (collections.isEmpty || requestCount == 0) {
    throw const FormatException(
      'The Requestly export contains no importable HTTP or GraphQL requests.',
    );
  }
  return RequestlyImportResult(collections: collections, warnings: warnings);
}

bool _isDeleted(
  Map<String, dynamic> record,
  Map<String, Map<String, dynamic>> byId,
) {
  if (record['deleted'] == true) return true;
  final stack = <Map<String, dynamic>>[record];
  final visited = <String>{};
  while (stack.isNotEmpty) {
    final current = stack.removeLast();
    if (current['deleted'] == true) return true;
    for (final field in const ['parentId', 'collectionId']) {
      final parentId = _stringify(current[field]).trim();
      if (parentId.isEmpty || !visited.add(parentId)) continue;
      final parent = byId[parentId];
      if (parent != null) {
        if (parent['deleted'] == true) return true;
        stack.add(parent);
      }
    }
  }
  return false;
}

String? _apiTargetKey(
  Map<String, dynamic> record,
  Map<String, _CollectionNode> nodesByKey,
  bool legacy,
) {
  if (legacy) {
    final collectionId = _stringify(record['collectionId']).trim();
    if (collectionId.isNotEmpty && nodesByKey.containsKey(collectionId)) {
      return collectionId;
    }
  }
  final parentId = _stringify(record['parentId']).trim();
  if (parentId.isNotEmpty && nodesByKey.containsKey(parentId)) {
    return parentId;
  }
  return null;
}

ApiRequest _parseHttpApi(
  Map<String, dynamic> record,
  Map<String, dynamic> data,
  bool legacy,
  List<String> warnings,
) {
  final requestRaw = data['request'];
  if (requestRaw is! Map) {
    throw const FormatException('Missing Requestly request object.');
  }
  final request = _map(requestRaw);
  final headers = _mappedPairs(request['headers'], headers: true);
  final params = _mappedPairs(
    request['queryParams'] ?? request['query_params'],
    headers: false,
  );
  final pathVariables = request['pathVariables'] ?? request['path_variables'];
  final url = _applyPathVariables(_stringify(request['url']), pathVariables);
  final method = _httpMethod(request['method'], fallback: 'GET');
  final body = legacy
      ? _parseLegacyBody(request, headers, warnings)
      : _parseCurrentBody(request, headers, warnings);
  final auth = _parseAuth(data['auth'] ?? request['auth'], warnings);
  final name = _requestName(_stringify(record['name']), url);
  final id = _stringify(record['id']).trim();
  return ApiRequest(
    id: id.isEmpty ? null : id,
    name: name,
    spec: ApiRequestSpec(
      method: method,
      url: url,
      headers: headers,
      body: body,
    ),
    params: params,
    auth: auth,
  );
}

ApiRequest _parseGraphqlApi(
  Map<String, dynamic> record,
  Map<String, dynamic> data,
  bool legacy,
  List<String> warnings,
) {
  final requestRaw = data['request'];
  if (requestRaw is! Map) {
    throw const FormatException('Missing Requestly GraphQL request object.');
  }
  final request = _map(requestRaw);
  final headers = _mappedPairs(request['headers'], headers: true);
  final params = _mappedPairs(
    request['queryParams'] ?? request['query_params'],
    headers: false,
  );
  final url = _applyPathVariables(
    _stringify(request['url']),
    request['pathVariables'] ?? request['path_variables'],
  );
  final method = _httpMethod(request['method'], fallback: 'POST');
  final query = _stringify(
    legacy
        ? (request['query'] ?? request['operation'])
        : (request['query'] ?? request['operation']),
  );
  final variables = request['variables'];
  String variablesText = '';
  if (variables is String) {
    variablesText = variables;
  } else if (variables is Map || variables is List) {
    variablesText = const JsonEncoder.withIndent('  ').convert(variables);
  } else if (variables != null) {
    variablesText = _stringify(variables);
  }
  final operationName = _stringify(request['operationName']).trim();
  final body = ApiBody(
    mode: ApiBodyMode.graphql,
    text: query,
    graphqlVariables: variablesText,
    operationName: operationName,
  );
  final auth = _parseAuth(data['auth'] ?? request['auth'], warnings);
  final schemaSource = data['schemaSource'] ?? request['schemaSource'];
  final schemaUrl = _parseSchemaSource(schemaSource, warnings);
  final name = _requestName(_stringify(record['name']), url);
  final id = _stringify(record['id']).trim();
  return ApiRequest(
    id: id.isEmpty ? null : id,
    name: name,
    spec: ApiRequestSpec(
      method: method,
      url: url,
      headers: headers,
      body: body,
    ),
    params: params,
    auth: auth,
    graphqlSchemaUrl: schemaUrl,
  );
}

String _parseSchemaSource(Object? raw, List<String> warnings) {
  final map = _map(raw);
  if (map.isEmpty) return '';
  final kind = _stringify(map['kind']).trim().toLowerCase();
  if (kind == 'url') {
    return _stringify(map['documentUrl']).trim();
  }
  if (kind == 'file') {
    warnings.add(
      'A Requestly GraphQL schema file was not attached; re-attach it in the '
      'GraphQL tab.',
    );
  }
  return '';
}

ApiBody _parseCurrentBody(
  Map<String, dynamic> request,
  List<ApiKeyValue> headers,
  List<String> warnings,
) {
  final bodyRaw = request['body'];
  final body = bodyRaw is Map ? _map(bodyRaw) : const <String, dynamic>{};
  final raw = bodyRaw is String ? bodyRaw : _stringify(body['raw']);
  Object? typeRaw = body['contentType'];
  if (_stringify(typeRaw).trim().isEmpty) {
    typeRaw = request['contentType'];
  }
  final type = _bodyType(typeRaw);
  final formDataRaw = body['formData'];
  final formDataList = formDataRaw is List ? formDataRaw : null;
  final formUrlRaw = body['formUrlEncoded'];
  final formUrlList = formUrlRaw is List ? formUrlRaw : null;

  if (type == 'multipart' ||
      (formDataList != null && formDataList.isNotEmpty)) {
    if (formDataList != null && formDataList.isNotEmpty) {
      final fields = _multipartFields(formDataList, warnings);
      if (fields.isNotEmpty) {
        return ApiBody(mode: ApiBodyMode.multipart, multipart: fields);
      }
      if (raw.isNotEmpty) {
        warnings.add(
          'A Requestly multipart request had no usable form fields; its raw '
          'body was imported as text.',
        );
        return ApiBody(mode: ApiBodyMode.raw, text: raw);
      }
      return ApiBody(mode: ApiBodyMode.multipart, multipart: fields);
    }
    if (raw.isNotEmpty) {
      warnings.add(
        'A Requestly multipart body without form fields was imported as raw '
        'text.',
      );
      return ApiBody(mode: ApiBodyMode.raw, text: raw);
    }
    return ApiBody();
  }

  if (type == 'form' ||
      (type == 'none' && formUrlList != null && formUrlList.isNotEmpty)) {
    _ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    if (formUrlList != null) {
      final parts = <String>[];
      for (final entry in formUrlList) {
        final row = _map(entry);
        if (row.isEmpty || !_enabled(row)) continue;
        final key = _stringify(row['key'] ?? row['name']);
        if (key.trim().isEmpty) continue;
        parts.add(
          '${Uri.encodeQueryComponent(key)}='
          '${Uri.encodeQueryComponent(_stringify(row['value']))}',
        );
      }
      return ApiBody(mode: ApiBodyMode.raw, text: parts.join('&'));
    }
    return ApiBody(mode: ApiBodyMode.raw, text: raw);
  }

  if (type == 'json') {
    return ApiBody(mode: ApiBodyMode.json, text: raw);
  }
  if (type == 'raw') {
    final rawContentType = _stringify(body['rawContentType']).trim();
    if (rawContentType.isNotEmpty) {
      _ensureHeader(headers, 'Content-Type', rawContentType);
    }
    return ApiBody(mode: ApiBodyMode.raw, text: raw);
  }
  if (type == 'binary') {
    final binaryText = _stringify(body['binary']);
    final binary = binaryText.isNotEmpty ? binaryText : raw;
    if (binary.isEmpty) return ApiBody();
    warnings.add(
      'A Requestly binary body was imported as raw text; review it before '
      'sending.',
    );
    return ApiBody(mode: ApiBodyMode.raw, text: binary);
  }
  if (type == 'none') {
    if (raw.isNotEmpty) return ApiBody(mode: ApiBodyMode.raw, text: raw);
    return ApiBody();
  }
  if (raw.isNotEmpty) {
    warnings.add(
      'Unsupported Requestly body content type "${_stringify(typeRaw)}"; '
      'imported as raw text.',
    );
    return ApiBody(mode: ApiBodyMode.raw, text: raw);
  }
  warnings.add(
    'Unsupported Requestly body content type "${_stringify(typeRaw)}"; '
    'the body was imported empty.',
  );
  return ApiBody();
}

ApiBody _parseLegacyBody(
  Map<String, dynamic> request,
  List<ApiKeyValue> headers,
  List<String> warnings,
) {
  final contentType = _stringify(request['contentType']).trim();
  final kind = _mimeKind(contentType);
  final body = request['body'];
  final container = _map(request['bodyContainer']);

  if (body is String) {
    if (body.isNotEmpty || kind != 'none') {
      return _legacyTextBody(body, contentType, kind, headers, warnings);
    }
  } else if (body is List) {
    return _legacyEntriesBody(body, contentType, kind, headers, warnings);
  } else if (body is Map) {
    final bodyMap = _map(body);
    const currentBodyKeys = {
      'raw',
      'formData',
      'formUrlEncoded',
      'binary',
      'rawContentType',
    };
    if (bodyMap.keys.any(currentBodyKeys.contains)) {
      return _parseCurrentBody(
        {...request, 'body': bodyMap},
        headers,
        warnings,
      );
    }
    final fromBody = _legacyContainerBody(
      bodyMap,
      contentType,
      kind,
      headers,
      warnings,
    );
    if (fromBody != null) return fromBody;
  }

  if (container.isNotEmpty) {
    final fromContainer = _legacyContainerBody(
      container,
      contentType,
      kind,
      headers,
      warnings,
    );
    if (fromContainer != null) return fromContainer;
  }
  return ApiBody();
}

ApiBody _legacyEntriesBody(
  List<dynamic> entries,
  String contentType,
  String kind,
  List<ApiKeyValue> headers,
  List<String> warnings,
) {
  if (kind == 'multipart') {
    final fields = _multipartFields(entries, warnings);
    return ApiBody(mode: ApiBodyMode.multipart, multipart: fields);
  }
  _ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
  final parts = <String>[];
  for (final entry in entries) {
    final row = _map(entry);
    if (row.isEmpty || !_enabled(row)) continue;
    final key = _stringify(row['key'] ?? row['name']);
    if (key.trim().isEmpty) continue;
    parts.add(
      '${Uri.encodeQueryComponent(key)}='
      '${Uri.encodeQueryComponent(_legacyFormValue(row['value']))}',
    );
  }
  return ApiBody(mode: ApiBodyMode.raw, text: parts.join('&'));
}

ApiBody? _legacyContainerBody(
  Map<String, dynamic> container,
  String contentType,
  String kind,
  List<ApiKeyValue> headers,
  List<String> warnings,
) {
  if (container.isEmpty) return null;
  final textRaw = container['text'];
  final formRaw = container['form'];
  final multipartRaw = container['multipartForm'];

  if (kind == 'multipart' && multipartRaw is List) {
    return ApiBody(
      mode: ApiBodyMode.multipart,
      multipart: _multipartFields(multipartRaw, warnings),
    );
  }
  if (kind == 'form' && _hasContainerValue(formRaw)) {
    final body = _legacyFormValueBody(formRaw, headers);
    if (body != null) return body;
  }
  if (multipartRaw is List && multipartRaw.isNotEmpty) {
    return ApiBody(
      mode: ApiBodyMode.multipart,
      multipart: _multipartFields(multipartRaw, warnings),
    );
  }
  if (_hasContainerValue(formRaw)) {
    final body = _legacyFormValueBody(formRaw, headers);
    if (body != null) return body;
  }
  if (textRaw != null && (kind != 'none' || _stringify(textRaw).isNotEmpty)) {
    return _legacyTextBody(
      _stringify(textRaw),
      contentType,
      kind,
      headers,
      warnings,
    );
  }
  return null;
}

bool _hasContainerValue(Object? raw) {
  if (raw == null) return false;
  if (raw is List) return raw.isNotEmpty;
  if (raw is Map) return raw.isNotEmpty;
  if (raw is String) return raw.isNotEmpty;
  return true;
}

ApiBody? _legacyFormValueBody(Object? raw, List<ApiKeyValue> headers) {
  _ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
  final parts = <String>[];
  void addPair(Object? key, Object? value) {
    final keyText = _stringify(key);
    if (keyText.trim().isEmpty) return;
    parts.add(
      '${Uri.encodeQueryComponent(keyText)}='
      '${Uri.encodeQueryComponent(_legacyFormValue(value))}',
    );
  }

  if (raw is List) {
    for (final entry in raw) {
      final row = _map(entry);
      if (row.isNotEmpty) {
        if (!_enabled(row)) continue;
        addPair(row['key'] ?? row['name'], row['value']);
      }
    }
  } else if (raw is Map) {
    final map = _map(raw);
    for (final entry in map.entries) {
      addPair(entry.key, entry.value);
    }
  } else if (raw is String) {
    return ApiBody(mode: ApiBodyMode.raw, text: raw);
  } else {
    return null;
  }
  return ApiBody(mode: ApiBodyMode.raw, text: parts.join('&'));
}

String _legacyFormValue(Object? value) {
  if (value is String) return value;
  if (value == null) return '';
  if (value is List) {
    final parts = <String>[];
    for (final item in value) {
      if (item is Map) {
        final ref = _map(item);
        parts.add(_stringify(ref['name'] ?? ref['path'] ?? ref['id']));
      } else {
        parts.add(_stringify(item));
      }
    }
    return parts.join(',');
  }
  if (value is Map) {
    final map = _map(value);
    return _stringify(map['name'] ?? map['path'] ?? map['value'] ?? map['id']);
  }
  return _stringify(value);
}

ApiBody _legacyTextBody(
  String text,
  String contentType,
  String kind,
  List<ApiKeyValue> headers,
  List<String> warnings,
) {
  switch (kind) {
    case 'json':
      return ApiBody(mode: ApiBodyMode.json, text: text);
    case 'form':
      _ensureHeader(
        headers,
        'Content-Type',
        'application/x-www-form-urlencoded',
      );
      return ApiBody(mode: ApiBodyMode.raw, text: text);
    case 'multipart':
      warnings.add(
        'A Requestly multipart body was imported as raw text; review it before '
        'sending.',
      );
      return ApiBody(mode: ApiBodyMode.raw, text: text);
    case 'binary':
      warnings.add(
        'A Requestly binary body was imported as raw text; review it before '
        'sending.',
      );
      return ApiBody(mode: ApiBodyMode.raw, text: text);
    case 'raw':
      if (contentType.isNotEmpty) {
        _ensureHeader(headers, 'Content-Type', contentType);
      }
      return ApiBody(mode: ApiBodyMode.raw, text: text);
    case 'none':
      return text.isEmpty
          ? ApiBody()
          : ApiBody(mode: ApiBodyMode.raw, text: text);
    default:
      if (contentType.isNotEmpty) {
        _ensureHeader(headers, 'Content-Type', contentType);
      }
      return ApiBody(mode: ApiBodyMode.raw, text: text);
  }
}

List<ApiMultipartField> _multipartFields(
  List<dynamic> entries,
  List<String> warnings,
) {
  final fields = <ApiMultipartField>[];
  for (final entry in entries) {
    final row = _map(entry);
    if (row.isEmpty) continue;
    final name = _stringify(row['key'] ?? row['name']).trim();
    if (name.isEmpty) continue;
    final enabled = _enabled(row);
    final contentType = _stringify(row['contentType']).trim();
    final rawId = _stringify(row['id']).trim();
    final id = rawId.isEmpty ? null : rawId;
    final value = row['value'];
    if (value is String) {
      fields.add(
        ApiMultipartField(
          id: id,
          name: name,
          value: value,
          contentType: contentType,
          enabled: enabled,
        ),
      );
    } else if (value is List) {
      for (final item in value) {
        if (item is String) {
          fields.add(
            ApiMultipartField(
              name: name,
              value: item,
              contentType: contentType,
              enabled: enabled,
            ),
          );
        } else if (item is Map) {
          fields.add(
            _fileField(name, _map(item), contentType, enabled, warnings),
          );
        } else if (item != null) {
          fields.add(
            ApiMultipartField(
              name: name,
              value: _stringify(item),
              contentType: contentType,
              enabled: enabled,
            ),
          );
        }
      }
    } else if (value is Map) {
      fields.add(_fileField(name, _map(value), contentType, enabled, warnings));
    } else {
      fields.add(
        ApiMultipartField(
          id: id,
          name: name,
          value: _stringify(value),
          contentType: contentType,
          enabled: enabled,
        ),
      );
    }
  }
  return fields;
}

ApiMultipartField _fileField(
  String fieldName,
  Map<String, dynamic> ref,
  String parentContentType,
  bool enabled,
  List<String> warnings,
) {
  final name = _stringify(ref['name']).trim();
  var path = _stringify(ref['path']).trim();
  if (path.isEmpty) {
    warnings.add(
      'A Requestly multipart file "$fieldName" had no path; using its '
      'filename instead.',
    );
    path = name;
  }
  final refContentType = _stringify(ref['contentType']).trim();
  final contentType = refContentType.isNotEmpty
      ? refContentType
      : parentContentType;
  var filename = name;
  if (filename.isEmpty && path.isNotEmpty) {
    final segments = path.split(RegExp(r'[/\\]'));
    filename = segments.isEmpty ? '' : segments.last;
  }
  final rawId = _stringify(ref['id']).trim();
  return ApiMultipartField(
    id: rawId.isEmpty ? null : rawId,
    name: fieldName,
    path: path,
    filename: filename,
    contentType: contentType,
    isFile: true,
    enabled: enabled,
  );
}

List<ApiKeyValue> _mappedPairs(Object? raw, {required bool headers}) {
  final result = <ApiKeyValue>[];
  for (final item in _asList(raw)) {
    final row = _map(item);
    if (row.isEmpty) continue;
    final key = _stringify(row['key'] ?? row['name']).trim();
    if (key.isEmpty) continue;
    if (headers) {
      final lower = key.toLowerCase();
      if (lower == 'host' || lower == 'content-length') continue;
    }
    final id = _stringify(row['id']).trim();
    result.add(
      ApiKeyValue(
        id: id.isEmpty ? null : id,
        key: key,
        value: _stringify(row['value']),
        enabled: _enabled(row),
      ),
    );
  }
  return result;
}

void _ensureHeader(List<ApiKeyValue> headers, String name, String value) {
  final lower = name.toLowerCase();
  if (headers.any((header) => header.key.trim().toLowerCase() == lower)) {
    return;
  }
  headers.add(ApiKeyValue(key: name, value: value));
}

String _applyPathVariables(String url, Object? raw) {
  final entries = <MapEntry<String, String>>[];
  for (final item in _asList(raw)) {
    final row = _map(item);
    if (row.isEmpty) continue;
    final key = _stringify(row['key'] ?? row['name']).trim();
    if (key.isEmpty) continue;
    final value = _stringify(row['value']);
    if (value.isEmpty) continue;
    entries.add(MapEntry(key, value));
  }
  if (entries.isEmpty) return url;
  entries.sort((a, b) => b.key.length.compareTo(a.key.length));
  var result = url;
  for (final entry in entries) {
    result = result
        .replaceAll('{${entry.key}}', entry.value)
        .replaceAll(':${entry.key}', entry.value);
  }
  return result;
}

List<ApiKeyValue> _collectionVariables(Object? raw) {
  final map = _map(raw);
  if (map.isEmpty) return [];
  final result = <ApiKeyValue>[];
  for (final entry in map.entries) {
    final key = _stringify(entry.key).trim();
    if (key.isEmpty) continue;
    final valueMap = _map(entry.value);
    final sync = valueMap['syncValue'];
    final local = valueMap['localValue'];
    final value = sync != null
        ? _stringify(sync)
        : (local != null ? _stringify(local) : '');
    final isEnabled = valueMap['isEnabled'];
    final id = _stringify(valueMap['id']).trim();
    result.add(
      ApiKeyValue(
        id: id.isEmpty ? null : id,
        key: key,
        value: value,
        enabled: isEnabled is bool ? isEnabled : true,
      ),
    );
  }
  return result;
}

ApiAuth _parseAuth(Object? raw, List<String> warnings) {
  if (raw == null) return ApiAuth();
  final map = _map(raw);
  if (map.isEmpty) return ApiAuth();
  if (map.containsKey('currentAuthType') ||
      map.containsKey('authConfigStore')) {
    return _parseLegacyAuth(map, warnings);
  }

  final typeRaw = _stringify(map['type']).trim();
  final type = typeRaw.toLowerCase();
  if (type.isEmpty) return ApiAuth();
  switch (type) {
    case 'inherit':
      return ApiAuth(type: ApiAuthType.inherit);
    case 'none':
    case 'no_auth':
    case 'noauth':
      return ApiAuth(type: ApiAuthType.none);
    case 'basic_auth':
    case 'basic':
      return ApiAuth(
        type: ApiAuthType.basic,
        username: _stringify(map['username']),
        password: _stringify(map['password']),
      );
    case 'bearer_token':
    case 'bearer':
      final prefix = map['headerPrefix'];
      if (prefix == null) {
        warnings.add(
          'Requestly bearer auth headerPrefix was missing; imported using '
          'the standard "Bearer" prefix.',
        );
      } else {
        final prefixText = _stringify(prefix).trim();
        if (prefixText.isNotEmpty && prefixText != 'Bearer') {
          warnings.add(
            'Requestly bearer auth headerPrefix "$prefixText" was not '
            'imported; using "Bearer".',
          );
        }
      }
      return ApiAuth(
        type: ApiAuthType.bearer,
        token: _stringify(map['token'] ?? map['bearer']),
      );
    case 'api_key':
    case 'apikey':
      final placement = _stringify(map['placement']).trim().toLowerCase();
      return ApiAuth(
        type: ApiAuthType.apiKey,
        apiKeyName: _stringify(map['key'] ?? map['name'] ?? map['headerName']),
        apiKeyValue: _stringify(map['value']),
        apiKeyInHeader: placement != 'query_param' && placement != 'query',
      );
    case 'digest_auth':
    case 'digest':
      return ApiAuth(
        type: ApiAuthType.digest,
        username: _stringify(map['username']),
        password: _stringify(map['password']),
      );
    case 'oauth_2':
    case 'oauth2':
    case 'oauth':
      final configRaw = map['config'];
      final config = configRaw is Map ? _map(configRaw) : map;
      String field(String name) => _stringify(config[name] ?? map[name]);
      final grantRaw = _stringify(config['grantType'] ?? map['grantType'])
          .trim();
      final grant = grantRaw.toLowerCase();
      if (grant == 'client_credentials') {
        return ApiAuth(
          type: ApiAuthType.oauth2,
          oauthTokenUrl: field('tokenUrl'),
          oauthClientId: field('clientId'),
          oauthClientSecret: field('clientSecret'),
          oauthScope: field('scope'),
          oauthGrant: ApiOAuth2Grant.clientCredentials,
          oauthRefreshToken: field('refreshToken'),
        );
      }
      if (grant == 'password') {
        return ApiAuth(
          type: ApiAuthType.oauth2,
          username: field('username'),
          password: field('password'),
          oauthTokenUrl: field('tokenUrl'),
          oauthClientId: field('clientId'),
          oauthClientSecret: field('clientSecret'),
          oauthScope: field('scope'),
          oauthGrant: ApiOAuth2Grant.password,
          oauthRefreshToken: field('refreshToken'),
        );
      }
      final display = grantRaw.isEmpty ? 'unknown' : grantRaw;
      warnings.add(
        'OAuth 2.0 grant "$display" was not imported; reconfigure auth.',
      );
      return ApiAuth(type: ApiAuthType.inherit);
    default:
      warnings.add(
        'Unsupported Requestly auth type "$typeRaw" was imported as '
        'inherited auth.',
      );
      return ApiAuth(type: ApiAuthType.inherit);
  }
}

ApiAuth _parseLegacyAuth(Map<String, dynamic> map, List<String> warnings) {
  final current = _stringify(map['currentAuthType']).trim().toUpperCase();
  final store = _map(map['authConfigStore']);
  switch (current) {
    case 'NO_AUTH':
      return ApiAuth(type: ApiAuthType.none);
    case 'INHERIT':
      return ApiAuth(type: ApiAuthType.inherit);
    case 'BEARER_TOKEN':
      final config = _map(store['BEARER_TOKEN']);
      return ApiAuth(
        type: ApiAuthType.bearer,
        token: _stringify(config['bearer'] ?? config['token']),
      );
    case 'BASIC_AUTH':
      final config = _map(store['BASIC_AUTH']);
      return ApiAuth(
        type: ApiAuthType.basic,
        username: _stringify(config['username']),
        password: _stringify(config['password']),
      );
    case 'API_KEY':
      final config = _map(store['API_KEY']);
      final addTo = _stringify(config['addTo']).trim().toUpperCase();
      return ApiAuth(
        type: ApiAuthType.apiKey,
        apiKeyName: _stringify(config['key'] ?? config['name']),
        apiKeyValue: _stringify(config['value']),
        apiKeyInHeader: addTo != 'QUERY' && addTo != 'QUERY_PARAM',
      );
    case '':
      return ApiAuth(type: ApiAuthType.inherit);
    default:
      warnings.add(
        'Unsupported Requestly auth type "$current" was imported as '
        'inherited auth.',
      );
      return ApiAuth(type: ApiAuthType.inherit);
  }
}

String _httpMethod(Object? raw, {required String fallback}) {
  if (raw is! String) return fallback;
  final value = raw.trim().toUpperCase();
  if (value.isEmpty || !_methodToken.hasMatch(value)) return fallback;
  return value;
}

final RegExp _methodToken = RegExp(r"^[A-Za-z!#$%&'*+\-.^_`|~0-9]+$");

String _bodyType(Object? raw) {
  final text = _stringify(raw).trim().toLowerCase();
  switch (text) {
    case '':
    case 'none':
      return 'none';
    case 'json':
    case 'application/json':
      return 'json';
    case 'raw':
      return 'raw';
    case 'form':
    case 'application/x-www-form-urlencoded':
    case 'x-www-form-urlencoded':
      return 'form';
    case 'multipart/form-data':
    case 'multipart':
    case 'form-data':
      return 'multipart';
    case 'binary':
    case 'application/octet-stream':
    case 'octet-stream':
      return 'binary';
    default:
      return text;
  }
}

String _mimeKind(String contentType) {
  final text = contentType.trim().toLowerCase();
  if (text.isEmpty || text == 'none') return 'none';
  if (text == 'json' || text.contains('json')) return 'json';
  if (text == 'raw') return 'raw';
  if (text == 'form' || text.contains('x-www-form-urlencoded')) return 'form';
  if (text == 'multipart' ||
      text == 'form-data' ||
      text.contains('multipart/form-data')) {
    return 'multipart';
  }
  if (text == 'binary' ||
      text.contains('octet-stream') ||
      text.startsWith('image/') ||
      text.startsWith('audio/') ||
      text.startsWith('video/') ||
      text.contains('pdf') ||
      text.contains('zip')) {
    return 'binary';
  }
  if (text.startsWith('text/') ||
      text.contains('xml') ||
      text.contains('javascript') ||
      text.contains('yaml')) {
    return 'raw';
  }
  return 'raw';
}

String _unsupportedTypeLabel(String type) {
  switch (type) {
    case 'grpc':
      return 'gRPC';
    case 'websocket':
      return 'WebSocket';
    case 'mqtt':
      return 'MQTT';
    case 'socketio':
      return 'Socket.IO';
    default:
      return type;
  }
}

String _requestName(String recordName, String url) {
  final name = recordName.trim();
  if (name.isNotEmpty) return name;
  final trimmedUrl = url.trim();
  if (trimmedUrl.isEmpty) return 'Untitled request';
  final uri = Uri.tryParse(trimmedUrl);
  if (uri != null) {
    final path = uri.path;
    if (path.isNotEmpty && path != '/') {
      final segments = path.split('/').where((part) => part.isNotEmpty);
      if (segments.isNotEmpty) return segments.last;
    }
    if (uri.host.isNotEmpty) return uri.host;
  }
  return trimmedUrl;
}

bool _enabled(Map<String, dynamic> row) {
  final isEnabled = row['isEnabled'];
  if (isEnabled is bool) return isEnabled;
  final disabled = row['disabled'];
  if (disabled is bool) return !disabled;
  final enabled = row['enabled'];
  if (enabled is bool) return enabled;
  return true;
}

bool _hasScripts(Object? raw) {
  if (raw == null) return false;
  if (raw is String) return raw.trim().isNotEmpty;
  if (raw is List) return raw.isNotEmpty;
  if (raw is Map) return raw.isNotEmpty;
  return true;
}

Map<String, dynamic> _map(Object? raw) {
  if (raw is Map) {
    return {for (final entry in raw.entries) '${entry.key}': entry.value};
  }
  return const <String, dynamic>{};
}

List<dynamic> _asList(Object? raw) => raw is List ? raw : const [];

String _stringify(Object? value) {
  if (value == null) return '';
  if (value is String) return value;
  if (value is num || value is bool) return value.toString();
  try {
    return jsonEncode(value);
  } catch (_) {
    return value.toString();
  }
}

class _CollectionNode {
  _CollectionNode({
    required this.key,
    required this.id,
    required this.name,
    required this.record,
  });

  final String key;
  final String id;
  final String name;
  final Map<String, dynamic> record;
  String? parentKey;
  final List<Object> children = [];
}

class _CollectionRef {
  const _CollectionRef(this.key);

  final String key;
}
