/// OpenAPI 3.0/3.1 JSON or YAML import.
///
/// The importer is deliberately forgiving in the same way as the Postman
/// importer: one bad operation, parameter or `$ref` becomes a warning, never a
/// failed collection. Only document-level problems (empty input, invalid
/// JSON/YAML, a non-OpenAPI-3 root) throw [FormatException].
///
/// YAML input (including anchors and aliases) is converted to the equivalent
/// JSON value first, then the JSON converter below runs unchanged.
///
/// Conversion rules:
/// - The first server becomes the collection variable `baseUrl`; request URLs
///   are `{{baseUrl}}<path>`. Declared server variables (including `baseUrl`)
///   are also returned on [OpenApiImportResult.variables] so the host can
///   create them in a collection-specific environment.
/// - Each imported request keeps the standard operation metadata (resolved
///   parameters, request body, responses, descriptions and vendor extensions)
///   in [ApiRequest.documentation] for the API details dialog.
/// - Tags become folders in declaration order; untagged operations stay at the
///   collection root. An operation with several tags uses the first.
/// - Path parameters become request variables, `{id}` becomes `{{id}}`, query
///   and header parameters become rows (optional rows disabled).
/// - The first supported request body media type is imported: JSON, form
///   urlencoded, multipart, or raw/base64 for anything else.
/// - Collection and operation security become Basic / Bearer / API-key auth;
///   OAuth 2.0 is imported as a Bearer placeholder with a warning.
library;

import 'dart:convert';
import 'dart:io';

import 'package:yaml/yaml.dart';

import 'api_models.dart';

/// Hard input cap (2 MiB of UTF-8).
const int openApiMaxInputBytes = 2 * 1024 * 1024;

/// Hard operation cap per document.
const int openApiMaxOperations = 2000;

/// Upper bound on returned warnings; duplicates are collapsed first.
const int openApiMaxWarnings = 200;

const int _maxRefDepth = 32;
const int _maxSchemaDepth = 64;
const int _maxBodyProperties = 100;

/// True when [source] looks like a pasted JSON document rather than a path.
bool looksLikeOpenApiJson(String source) => source.trimLeft().startsWith('{');

/// True when [source] is pasted document text (JSON or YAML) rather than a
/// filesystem path.
bool looksLikeOpenApiDocument(String source) {
  final trimmed = source.trimLeft();
  if (trimmed.isEmpty) return false;
  if (trimmed.startsWith('{') || trimmed.startsWith('---')) return true;
  if (RegExp(r'^openapi\s*:', multiLine: true).hasMatch(trimmed)) return true;
  // Multi-line text cannot be a path; treat it as a document so the importer
  // reports the real problem instead of "file not found".
  return trimmed.contains('\n');
}

/// Read a pasted OpenAPI JSON/YAML document or a file path, then import it.
Future<OpenApiImportResult> importOpenApiSource(
  String source, {
  String? name,
}) async {
  final trimmed = source.trim();
  if (trimmed.isEmpty) {
    throw const FormatException(
      'Paste an OpenAPI 3 JSON or YAML document or enter a path to one.',
    );
  }
  final document = looksLikeOpenApiDocument(trimmed)
      ? trimmed
      : await File(trimmed).readAsString();
  return importOpenApi(document, name: name);
}

const Set<String> _httpMethods = {
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
};

class OpenApiImportResult {
  OpenApiImportResult({
    required this.collection,
    List<String>? warnings,
    List<ApiVariable>? variables,
  }) : warnings = warnings ?? const [],
       variables = variables ?? const [];

  final ApiCollection collection;
  final List<String> warnings;

  /// Server variables declared by the document (always including `baseUrl`),
  /// ready to merge into a collection-specific environment. Existing values
  /// with the same keys should be preserved by the host.
  final List<ApiVariable> variables;

  /// Requests at every depth of the imported tree.
  int get requestCount => collection.requests.length;

  /// Folders at every depth of the imported tree.
  int get folderCount {
    var count = 0;
    void walk(List<ApiItem> items) {
      for (final item in items) {
        if (item is ApiFolder) {
          count++;
          walk(item.items);
        }
      }
    }

    walk(collection.items);
    return count;
  }
}

/// Import an OpenAPI 3.0/3.1 JSON or YAML document.
///
/// Throws [FormatException] for document-level failures only. Everything else
/// is reported on [OpenApiImportResult.warnings].
OpenApiImportResult importOpenApi(
  String document, {
  String? name,
  int maxOperations = openApiMaxOperations,
  int maxInputBytes = openApiMaxInputBytes,
}) {
  final byteLength = utf8.encode(document).length;
  if (byteLength > maxInputBytes) {
    throw FormatException(
      'OpenAPI document is $byteLength bytes; the import limit is '
      '$maxInputBytes bytes.',
    );
  }
  final trimmed = document.trim();
  if (trimmed.isEmpty) {
    throw const FormatException(
      'OpenAPI document is empty. Paste an OpenAPI 3 JSON or YAML document or '
      'enter a path to one.',
    );
  }
  final Map<String, dynamic> root;
  if (trimmed.startsWith('{')) {
    Object? decoded;
    try {
      decoded = jsonDecode(trimmed);
    } catch (error) {
      throw FormatException('OpenAPI document is not valid JSON: $error');
    }
    if (decoded is! Map) {
      throw const FormatException('OpenAPI document must be a JSON object.');
    }
    root = Map<String, dynamic>.from(decoded);
  } else if (_looksLikeYaml(trimmed)) {
    root = _decodeYamlDocument(trimmed);
  } else {
    throw const FormatException('OpenAPI document must be a JSON object.');
  }
  final version = _text(root['openapi']).trim();
  if (version.isEmpty) {
    if (root['swagger'] != null) {
      throw const FormatException(
        'Swagger 2.0 documents are not supported; use OpenAPI 3.0 or 3.1.',
      );
    }
    throw const FormatException(
      'Not an OpenAPI 3 document: the "openapi" field is missing.',
    );
  }
  if (!version.startsWith('3.')) {
    throw FormatException(
      'Unsupported OpenAPI version "$version"; OpenAPI 3.0 or 3.1 is '
      'required.',
    );
  }

  final warnings = _WarningLog();
  final resolver = _RefResolver(root, warnings);
  final info = _map(root['info']);
  final title = _text(info['title']).trim();
  final documentName = title.isEmpty ? 'Imported OpenAPI collection' : title;
  final requestedName = (name ?? '').trim();
  final server = _importServer(root['servers'], warnings);
  final baseUrl = server.baseUrl;

  final collection = ApiCollection(
    name: requestedName.isEmpty ? documentName : requestedName,
    variables: [ApiKeyValue(key: 'baseUrl', value: baseUrl)],
    auth:
        _documentAuth(root, resolver, warnings) ??
        ApiAuth(type: ApiAuthType.session),
  );

  final tagOrder = <String>[];
  for (final entry in _list(root['tags'])) {
    final tag = entry is String ? entry.trim() : _text(_map(entry)['name']);
    if (tag.isNotEmpty && !tagOrder.contains(tag)) tagOrder.add(tag);
  }
  final folders = <String, ApiFolder>{};
  ApiFolder folderFor(String tag) {
    final existing = folders[tag];
    if (existing != null) return existing;
    if (!tagOrder.contains(tag)) tagOrder.add(tag);
    final folder = ApiFolder(name: tag);
    folders[tag] = folder;
    return folder;
  }

  final rootItems = <ApiItem>[];
  final paths = _map(root['paths']);
  var operationCount = 0;
  var skippedForCap = 0;

  for (final pathEntry in paths.entries) {
    final path = pathEntry.key;
    if (path.startsWith('x-')) continue;
    if (pathEntry.value is! Map) {
      warnings.add('Skipped path "$path": the path item is not an object.');
      continue;
    }
    final pathItem = resolver.resolve(pathEntry.value, context: 'Path "$path"');
    if (pathItem == null) continue;
    final pathParameters = _parameters(
      pathItem['parameters'],
      resolver,
      warnings,
      'Path "$path"',
    );

    for (final operationEntry in pathItem.entries) {
      final method = operationEntry.key.toLowerCase();
      if (!_httpMethods.contains(method)) continue;
      operationCount++;
      final label = '${method.toUpperCase()} $path';
      if (operationCount > maxOperations) {
        skippedForCap++;
        continue;
      }
      try {
        final operation = resolver.resolve(
          operationEntry.value,
          context: label,
        );
        if (operation == null) {
          warnings.add('Skipped $label: the operation is not an object.');
          continue;
        }
        final request = _requestFor(
          path: path,
          method: method,
          operation: operation,
          pathParameters: pathParameters,
          schemes: _map(_map(root['components'])['securitySchemes']),
          resolver: resolver,
          warnings: warnings,
          label: label,
        );
        request.documentation = _operationDocumentation(
          operation: operation,
          pathItem: pathItem,
          root: root,
          resolver: resolver,
        );
        final tags = _list(operation['tags'])
            .map((tag) => tag is String ? tag.trim() : '')
            .where((tag) => tag.isNotEmpty);
        if (tags.isEmpty) {
          rootItems.add(request);
        } else {
          folderFor(tags.first).items.add(request);
        }
      } catch (error) {
        warnings.add('Skipped $label: $error');
      }
    }
  }

  if (skippedForCap > 0) {
    warnings.add(
      'Imported only the first $maxOperations operations; $skippedForCap '
      'more were skipped.',
    );
  }
  if (paths.isEmpty) {
    warnings.add('The document has no paths; the collection is empty.');
  }
  if (root['webhooks'] != null) {
    warnings.add('OpenAPI webhooks are not imported.');
  }

  for (final tag in tagOrder) {
    final folder = folders[tag];
    if (folder != null && folder.items.isNotEmpty) {
      collection.items.add(folder);
    }
  }
  collection.items.addAll(rootItems);

  return OpenApiImportResult(
    collection: collection,
    warnings: warnings.finish(),
    variables: server.variables,
  );
}

Map<String, dynamic> _decodeYamlDocument(String document) {
  Object? parsed;
  try {
    parsed = loadYaml(document);
  } catch (error) {
    throw FormatException('OpenAPI YAML is not valid: $error');
  }
  if (parsed == null) {
    throw const FormatException('OpenAPI YAML document is empty.');
  }
  if (parsed is! Map) {
    throw const FormatException(
      'OpenAPI YAML must be a mapping at the top level.',
    );
  }
  final converted = _yamlToJson(
    parsed,
    depth: 0,
    seen: Set<Object>.identity(),
    budget: _YamlBudget(),
  );
  return Map<String, dynamic>.from(converted! as Map);
}

/// Node budget for YAML alias expansion.
class _YamlBudget {
  int remaining = 500000;

  void spend() {
    if (--remaining < 0) {
      throw const FormatException(
        'OpenAPI YAML expands to too many values (alias expansion limit).',
      );
    }
  }
}

/// Convert the `package:yaml` node graph to plain JSON values.
///
/// Scalar mapping keys (for example unquoted `200` response codes) become
/// strings. Recursive aliases, alias-expansion blow-ups and pathological
/// nesting are rejected instead of overflowing the stack.
Object? _yamlToJson(
  Object? value, {
  required int depth,
  required Set<Object> seen,
  required _YamlBudget budget,
}) {
  budget.spend();
  if (depth > 64) {
    throw const FormatException(
      'OpenAPI YAML is nested too deeply or contains a recursive alias.',
    );
  }
  if (value is Map) {
    if (!seen.add(value)) {
      throw const FormatException('OpenAPI YAML contains a recursive alias.');
    }
    final result = <String, dynamic>{};
    for (final entry in value.entries) {
      final key = entry.key;
      final text = switch (key) {
        String() => key,
        num() || bool() => '$key',
        _ => throw FormatException(
          'OpenAPI YAML keys must be scalar (got ${key.runtimeType}).',
        ),
      };
      result[text] = _yamlToJson(
        entry.value,
        depth: depth + 1,
        seen: seen,
        budget: budget,
      );
    }
    seen.remove(value);
    return result;
  }
  if (value is List) {
    if (!seen.add(value)) {
      throw const FormatException('OpenAPI YAML contains a recursive alias.');
    }
    final result = [
      for (final item in value)
        _yamlToJson(item, depth: depth + 1, seen: seen, budget: budget),
    ];
    seen.remove(value);
    return result;
  }
  if (value == null || value is String || value is num || value is bool) {
    return value;
  }
  throw FormatException(
    'OpenAPI YAML contains an unsupported value (${value.runtimeType}).',
  );
}

bool _looksLikeYaml(String document) {
  if (document.startsWith('---')) return true;
  if (RegExp(r'^openapi\s*:', multiLine: true).hasMatch(document)) return true;
  // Anything multi-line that is not JSON is far more likely to be YAML than a
  // broken JSON object, and the message should say so.
  return document.contains('\n');
}

class _ImportedServer {
  const _ImportedServer(this.baseUrl, this.variables);

  final String baseUrl;
  final List<ApiVariable> variables;
}

_ImportedServer _importServer(Object? raw, _WarningLog warnings) {
  _ImportedServer fallback() => _ImportedServer('http://localhost', [
    ApiVariable(key: 'baseUrl', value: 'http://localhost'),
  ]);
  if (raw == null) return fallback();
  if (raw is! List) {
    warnings.add('"servers" was not a list; using http://localhost.');
    return fallback();
  }
  if (raw.isEmpty) return fallback();
  final server = _map(raw.first);
  var url = _text(server['url']).trim();
  if (url.isEmpty) {
    warnings.add('The first server has no URL; using http://localhost.');
    return fallback();
  }
  final declared = _map(server['variables']);
  final variables = <String, ApiVariable>{};
  void addVariable(String name, String value) {
    final key = name.trim();
    if (key.isEmpty) return;
    variables.putIfAbsent(key, () => ApiVariable(key: key, value: value));
  }

  url = url.replaceAllMapped(RegExp(r'\{([^{}]+)\}'), (match) {
    final variable = match.group(1)!;
    final variableSpec = _map(declared[variable]);
    final defaultValue = _text(variableSpec['default']);
    if (defaultValue.isEmpty) {
      warnings.add(
        'Server variable "$variable" has no default; left as {$variable}.',
      );
      return match.group(0)!;
    }
    addVariable(variable, defaultValue);
    return defaultValue;
  });
  // Variables declared by the selected server become workspace variables even
  // when the URL template does not reference them.
  for (final entry in declared.entries) {
    final variable = entry.key.trim();
    if (variable.isEmpty) continue;
    final defaultValue = _text(_map(entry.value)['default']);
    if (defaultValue.isEmpty) continue;
    addVariable(variable, defaultValue);
  }
  if (!url.contains('://')) {
    url = url.startsWith('/')
        ? 'http://localhost$url'
        : 'http://localhost/$url';
    warnings.add('Server URL is relative; used http://localhost.');
  }
  url = url.replaceAll(RegExp(r'/+$'), '');
  // `baseUrl` is always the resolved server URL; keep it first for a stable
  // Globals/Environment order, then any additional declared server variables.
  final ordered = <ApiVariable>[
    ApiVariable(key: 'baseUrl', value: url),
    for (final variable in variables.values)
      if (variable.key != 'baseUrl') variable,
  ];
  return _ImportedServer(url, ordered);
}

ApiAuth? _documentAuth(
  Map<String, dynamic> root,
  _RefResolver resolver,
  _WarningLog warnings,
) {
  final components = _map(root['components']);
  return _securityAuth(
    root['security'],
    _map(components['securitySchemes']),
    resolver,
    warnings,
    'Collection security',
  );
}

ApiRequest _requestFor({
  required String path,
  required String method,
  required Map<String, dynamic> operation,
  required List<_ImportedParameter> pathParameters,
  required Map<String, dynamic> schemes,
  required _RefResolver resolver,
  required _WarningLog warnings,
  required String label,
}) {
  final parameters = <String, _ImportedParameter>{};
  for (final parameter in [
    ...pathParameters,
    ..._parameters(operation['parameters'], resolver, warnings, label),
  ]) {
    parameters[parameter.mergeKey] = parameter;
  }

  final declaredPath = {
    for (final parameter in parameters.values)
      if (parameter.location == 'path') parameter.name,
  };
  for (final match in RegExp(r'\{([^{}]+)\}').allMatches(path)) {
    final name = match.group(1)!.trim();
    if (name.isEmpty || declaredPath.contains(name)) continue;
    parameters['path:$name'] = _ImportedParameter(
      name: name,
      location: 'path',
      required: true,
      value: '<$name>',
    );
    warnings.add(
      '$label: path template variable "$name" has no parameter definition; '
      'added a placeholder.',
    );
  }

  var importedPath = path;
  for (final parameter in parameters.values) {
    if (parameter.location != 'path') continue;
    importedPath = importedPath.replaceAll(
      '{${parameter.name}}',
      '{{${parameter.name}}}',
    );
  }

  final headers = <ApiKeyValue>[
    for (final parameter in parameters.values)
      if (parameter.location == 'header')
        ApiKeyValue(
          key: parameter.name,
          value: parameter.value,
          enabled: parameter.required,
        ),
  ];
  final body = _requestBody(
    operation['requestBody'],
    resolver,
    warnings,
    label,
    headers,
  );

  final auth = _securityAuth(
    operation['security'],
    schemes,
    resolver,
    warnings,
    label,
  );

  final summary = _text(operation['summary']).trim();
  final operationId = _text(operation['operationId']).trim();
  final requestName = summary.isNotEmpty
      ? summary
      : operationId.isNotEmpty
      ? operationId
      : '${method.toUpperCase()} $path';

  if (operation['servers'] != null) {
    warnings.add(
      '$label: operation-level servers are ignored; baseUrl is used.',
    );
  }

  return ApiRequest(
    name: requestName,
    spec: ApiRequestSpec(
      method: method.toUpperCase(),
      url: '{{baseUrl}}${importedPath.startsWith('/') ? '' : '/'}$importedPath',
      headers: headers,
      body: body,
    ),
    params: [
      for (final parameter in parameters.values)
        if (parameter.location == 'query')
          ApiKeyValue(
            key: parameter.name,
            value: parameter.value,
            enabled: parameter.required,
          ),
    ],
    variables: [
      for (final parameter in parameters.values)
        if (parameter.location == 'path')
          ApiVariable(key: parameter.name, value: parameter.value),
    ],
    auth: auth ?? ApiAuth(),
  );
}

/// Resolve the standard OpenAPI operation metadata for the details dialog.
///
/// Local `$ref`s are expanded (cycle- and depth-safe) so the saved collection
/// is self-contained. If a pathological document exhausts the shared node
/// budget, fall back to the shallow operation object instead of bloating or
/// failing the import.
Map<String, dynamic> _operationDocumentation({
  required Map<String, dynamic> operation,
  required Map<String, dynamic> pathItem,
  required Map<String, dynamic> root,
  required _RefResolver resolver,
}) {
  Map<String, dynamic> shallow() => Map<String, dynamic>.from(operation);
  try {
    final raw = resolver.resolveDeeply(operation);
    final docs = raw is Map
        ? Map<String, dynamic>.from(raw)
        : <String, dynamic>{};
    final merged = <Map<String, dynamic>>[];
    String parameterKey(Map<String, dynamic> parameter) {
      final location = _text(parameter['in']).toLowerCase();
      final name = _text(parameter['name']);
      return '$location:${location == 'header' ? name.toLowerCase() : name}';
    }

    void addParameters(Object? rawList) {
      for (final item in _list(rawList)) {
        if (item is! Map) continue;
        final resolved = item[r'$ref'] is String
            ? resolver.resolveDeeply(item)
            : item;
        if (resolved is! Map) continue;
        final parameter = Map<String, dynamic>.from(resolved);
        final key = parameterKey(parameter);
        if (key == ':') {
          merged.add(parameter);
          continue;
        }
        final index = merged.indexWhere(
          (existing) => parameterKey(existing) == key,
        );
        if (index >= 0) {
          merged[index] = parameter;
        } else {
          merged.add(parameter);
        }
      }
    }

    addParameters(pathItem['parameters']);
    addParameters(docs['parameters']);
    if (merged.isNotEmpty) {
      docs['parameters'] = merged;
    } else {
      docs.remove('parameters');
    }
    if (!docs.containsKey('security') && root['security'] != null) {
      final security = resolver.resolveDeeply(root['security']);
      if (security != null) docs['security'] = security;
    }
    if (!docs.containsKey('servers')) {
      final servers = pathItem['servers'] ?? root['servers'];
      if (servers != null) {
        final resolved = resolver.resolveDeeply(servers);
        if (resolved != null) docs['servers'] = resolved;
      }
    }
    return docs;
  } on _DocLimitExceeded {
    return shallow();
  }
}

class _ImportedParameter {
  const _ImportedParameter({
    required this.name,
    required this.location,
    required this.required,
    required this.value,
  });

  final String name;
  final String location;
  final bool required;
  final String value;

  String get mergeKey =>
      '$location:${location == 'header' ? name.toLowerCase() : name}';
}

List<_ImportedParameter> _parameters(
  Object? raw,
  _RefResolver resolver,
  _WarningLog warnings,
  String context,
) {
  final parameters = <_ImportedParameter>[];
  if (raw == null) return parameters;
  if (raw is! List) {
    warnings.add('$context: "parameters" was not a list; ignored.');
    return parameters;
  }
  for (final entry in raw) {
    if (entry is! Map) {
      warnings.add('$context: skipped a parameter that is not an object.');
      continue;
    }
    final parameter = resolver.resolve(entry, context: '$context parameter');
    if (parameter == null) continue;
    final name = _text(parameter['name']).trim();
    final location = _text(parameter['in']).toLowerCase();
    if (name.isEmpty || location.isEmpty) {
      warnings.add('$context: skipped a parameter without "name"/"in".');
      continue;
    }
    if (location == 'cookie') {
      warnings.add('$context: cookie parameter "$name" is not supported.');
      continue;
    }
    if (location != 'path' && location != 'query' && location != 'header') {
      warnings.add(
        '$context: parameter "$name" has unsupported location "$location".',
      );
      continue;
    }
    final required = location == 'path' || _boolean(parameter['required']);
    final schema = _parameterSchema(
      parameter,
      resolver,
      '$context parameter "$name"',
    );
    final value =
        _parameterValue(
          parameter,
          schema,
          resolver,
          '$context parameter "$name"',
        ) ??
        _placeholderFor(schema, name, angleStrings: location == 'path');
    parameters.add(
      _ImportedParameter(
        name: name,
        location: location,
        required: required,
        value: value,
      ),
    );
  }
  return parameters;
}

Map<String, dynamic> _parameterSchema(
  Map<String, dynamic> parameter,
  _RefResolver resolver,
  String context,
) {
  final direct = parameter['schema'];
  if (direct != null) {
    return resolver.resolve(direct, context: '$context schema') ?? const {};
  }
  final content = _map(parameter['content']);
  if (content.isEmpty) return const {};
  final media =
      resolver.resolve(content.values.first, context: '$context content') ??
      const {};
  return resolver.resolve(media['schema'], context: '$context schema') ??
      const {};
}

String? _parameterValue(
  Map<String, dynamic> parameter,
  Map<String, dynamic> schema,
  _RefResolver resolver,
  String context,
) {
  final direct = _exampleFromContainer(parameter, resolver, context);
  if (direct != null) return direct;
  final content = _map(parameter['content']);
  if (content.isNotEmpty) {
    final media =
        resolver.resolve(content.values.first, context: '$context content') ??
        const {};
    final mediaExample = _exampleFromContainer(media, resolver, context);
    if (mediaExample != null) return mediaExample;
  }
  return _schemaValue(schema, resolver, context);
}

String? _exampleFromContainer(
  Map<String, dynamic> container,
  _RefResolver resolver,
  String context,
) {
  final example = _stringValue(container['example']);
  if (example != null) return example;
  final examples = _map(container['examples']);
  for (final entry in examples.values) {
    final resolved =
        resolver.resolve(entry, context: '$context example') ?? entry;
    final value = _stringValue(_map(resolved)['value']);
    if (value != null) return value;
  }
  return null;
}

String? _schemaValue(
  Map<String, dynamic> schema,
  _RefResolver resolver,
  String context,
) {
  final resolved =
      resolver.resolve(schema, context: '$context schema') ?? schema;
  final example = _stringValue(resolved['example']);
  if (example != null) return example;
  final examples = _list(resolved['examples']);
  for (final entry in examples) {
    final value = _stringValue(entry);
    if (value != null) return value;
  }
  final defaultValue = _stringValue(resolved['default']);
  if (defaultValue != null) return defaultValue;
  final constValue = _stringValue(resolved['const']);
  if (constValue != null) return constValue;
  final enumValues = _list(resolved['enum']);
  for (final entry in enumValues) {
    final value = _stringValue(entry);
    if (value != null) return value;
  }
  return null;
}

String _placeholderFor(
  Map<String, dynamic> schema,
  String name, {
  required bool angleStrings,
}) {
  final rawType = schema['type'];
  String type = '';
  if (rawType is List) {
    for (final entry in rawType) {
      if (entry is String && entry != 'null') {
        type = entry;
        break;
      }
    }
  } else if (rawType is String) {
    type = rawType;
  }
  return switch (type) {
    'integer' || 'number' => '0',
    'boolean' => 'false',
    'array' => '[]',
    'object' => '{}',
    _ => angleStrings ? '<$name>' : '',
  };
}

ApiBody _requestBody(
  Object? raw,
  _RefResolver resolver,
  _WarningLog warnings,
  String label,
  List<ApiKeyValue> headers,
) {
  if (raw == null) return ApiBody();
  final requestBody = resolver.resolve(raw, context: '$label request body');
  if (requestBody == null) {
    warnings.add('$label: request body could not be resolved; skipped.');
    return ApiBody();
  }
  final content = _map(requestBody['content']);
  final mediaKey = _pickMediaKey(content);
  if (mediaKey == null) {
    warnings.add('$label: request body has no content; skipped.');
    return ApiBody();
  }
  final media =
      resolver.resolve(content[mediaKey], context: '$label $mediaKey') ??
      const {};
  final mediaType = _mediaType(mediaKey);
  final schema =
      resolver.resolve(media['schema'], context: '$label $mediaType schema') ??
      const {};
  _ensureContentType(headers, mediaType);

  if (_isJsonMedia(mediaType)) {
    final example = _jsonExample(media, schema, resolver, '$label $mediaType');
    return ApiBody(
      mode: ApiBodyMode.json,
      text: example == null ? '{}' : _prettyJson(example),
    );
  }
  if (mediaType == 'application/x-www-form-urlencoded') {
    final fields = _schemaProperties(
      schema,
      resolver,
      warnings,
      '$label $mediaType',
    );
    if (fields.isEmpty) {
      warnings.add('$label: form body has no schema properties.');
    }
    final text = fields.entries
        .map(
          (entry) =>
              '${_encodeFormComponent(entry.key)}='
              '${_encodeFormComponent(_propertyValue(entry.value, resolver, entry.key, angleStrings: false))}',
        )
        .join('&');
    return ApiBody(mode: ApiBodyMode.raw, text: text);
  }
  if (mediaType.startsWith('multipart/form-data')) {
    final fields = _schemaProperties(
      schema,
      resolver,
      warnings,
      '$label $mediaType',
    );
    if (fields.isEmpty) {
      warnings.add('$label: multipart body has no schema properties.');
    }
    return ApiBody(
      mode: ApiBodyMode.multipart,
      multipart: [
        for (final entry in fields.entries)
          ApiMultipartField(
            name: entry.key,
            value: _propertyValue(
              entry.value,
              resolver,
              entry.key,
              angleStrings: true,
            ),
          ),
      ],
    );
  }

  final example = _mediaExample(media, schema, resolver, '$label $mediaType');
  if (_isTextualMedia(mediaType)) {
    final text = example == null
        ? ''
        : _stringValue(example) ?? _prettyJson(example);
    warnings.add(
      '$label: media type "$mediaType" was imported as a raw text body.',
    );
    return ApiBody(mode: ApiBodyMode.raw, text: text);
  }
  final encoded = example is String ? example.trim() : '';
  final base64Text = _looksLikeBase64(encoded) ? encoded : '';
  warnings.add(
    '$label: binary media type "$mediaType" was imported as a base64 body; '
    'add the payload before sending.',
  );
  return ApiBody(mode: ApiBodyMode.base64, base64: base64Text);
}

String? _pickMediaKey(Map<String, dynamic> content) {
  if (content.isEmpty) return null;
  final keys = content.keys.toList();
  for (final key in keys) {
    if (_mediaType(key) == 'application/json') return key;
  }
  for (final key in keys) {
    if (_mediaType(key).endsWith('+json')) return key;
  }
  for (final key in keys) {
    if (_mediaType(key).contains('json')) return key;
  }
  for (final key in keys) {
    if (_mediaType(key) == 'application/x-www-form-urlencoded') return key;
  }
  for (final key in keys) {
    if (_mediaType(key).startsWith('multipart/form-data')) return key;
  }
  return keys.first;
}

String _mediaType(String raw) => raw.split(';').first.trim().toLowerCase();

bool _isJsonMedia(String mediaType) =>
    mediaType == 'application/json' ||
    mediaType.endsWith('+json') ||
    mediaType.contains('/json');

bool _isTextualMedia(String mediaType) =>
    mediaType.startsWith('text/') ||
    mediaType.contains('xml') ||
    mediaType.contains('javascript') ||
    mediaType.contains('yaml') ||
    mediaType.contains('html') ||
    mediaType.contains('csv');

Object? _jsonExample(
  Map<String, dynamic> media,
  Map<String, dynamic> schema,
  _RefResolver resolver,
  String context,
) {
  final direct = media['example'];
  if (direct != null) {
    if (direct is String) {
      final trimmed = direct.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          return jsonDecode(trimmed);
        } catch (_) {
          return direct;
        }
      }
    }
    return direct;
  }
  final mediaExample = _firstExampleValue(
    media['examples'],
    resolver,
    '$context example',
  );
  if (mediaExample != null) return mediaExample;
  if (schema['example'] != null) return schema['example'];
  final schemaExamples = _list(schema['examples']);
  if (schemaExamples.isNotEmpty) return schemaExamples.first;
  if (schema['default'] != null) return schema['default'];
  return null;
}

Object? _mediaExample(
  Map<String, dynamic> media,
  Map<String, dynamic> schema,
  _RefResolver resolver,
  String context,
) {
  if (media['example'] != null) return media['example'];
  final example = _firstExampleValue(
    media['examples'],
    resolver,
    '$context example',
  );
  if (example != null) return example;
  if (schema['example'] != null) return schema['example'];
  final examples = _list(schema['examples']);
  if (examples.isNotEmpty) return examples.first;
  if (schema['default'] != null) return schema['default'];
  return null;
}

Object? _firstExampleValue(Object? raw, _RefResolver resolver, String context) {
  if (raw is List) {
    for (final entry in raw) {
      if (entry != null) return entry;
    }
    return null;
  }
  final examples = _map(raw);
  for (final entry in examples.values) {
    final resolved = resolver.resolve(entry, context: context) ?? entry;
    final map = _map(resolved);
    if (map.containsKey('value')) return map['value'];
  }
  return null;
}

Map<String, Map<String, dynamic>> _schemaProperties(
  Map<String, dynamic> schema,
  _RefResolver resolver,
  _WarningLog warnings,
  String context,
) {
  final properties = <String, Map<String, dynamic>>{};
  final queue = <Map<String, dynamic>>[schema];
  final seenRefs = <String>{};
  var steps = 0;
  while (queue.isNotEmpty) {
    if (++steps > _maxSchemaDepth) {
      warnings.add(
        '$context: schema nesting is too deep; fields were skipped.',
      );
      break;
    }
    final current = queue.removeAt(0);
    final ref = current[r'$ref'];
    if (ref is String && !seenRefs.add(ref)) {
      warnings.add('$context: cyclic schema \$ref "$ref"; stopped.');
      continue;
    }
    final resolved = resolver.resolve(current, context: context);
    if (resolved == null) continue;
    final declared = _map(resolved['properties']);
    for (final entry in declared.entries) {
      if (properties.length >= _maxBodyProperties) {
        warnings.add(
          '$context: only the first $_maxBodyProperties properties were '
          'imported.',
        );
        return properties;
      }
      if (properties.containsKey(entry.key)) continue;
      properties[entry.key] =
          resolver.resolve(entry.value, context: '$context.${entry.key}') ??
          _map(entry.value);
    }
    for (final part in _list(resolved['allOf'])) {
      final map = _map(part);
      if (map.isNotEmpty) queue.add(map);
    }
    for (final key in const ['oneOf', 'anyOf']) {
      final variants = _list(resolved[key]);
      if (variants.isNotEmpty && _map(variants.first).isNotEmpty) {
        queue.add(_map(variants.first));
      }
    }
  }
  return properties;
}

String _propertyValue(
  Map<String, dynamic> schema,
  _RefResolver resolver,
  String name, {
  required bool angleStrings,
}) {
  return _schemaValue(schema, resolver, name) ??
      _placeholderFor(schema, name, angleStrings: angleStrings);
}

void _ensureContentType(List<ApiKeyValue> headers, String value) {
  if (value.isEmpty) return;
  final exists = headers.any(
    (header) => header.key.toLowerCase() == 'content-type',
  );
  if (exists) return;
  headers.add(ApiKeyValue(key: 'Content-Type', value: value));
}

ApiAuth? _securityAuth(
  Object? raw,
  Map<String, dynamic> schemes,
  _RefResolver resolver,
  _WarningLog warnings,
  String context,
) {
  if (raw == null) return null;
  if (raw is! List) {
    warnings.add('$context: "security" was not a list; ignored.');
    return null;
  }
  if (raw.isEmpty) return ApiAuth(type: ApiAuthType.none);
  var sawRequirement = false;
  for (final entry in raw) {
    if (entry is! Map) {
      warnings.add('$context: ignored a malformed security requirement.');
      continue;
    }
    final requirement = Map<String, dynamic>.from(entry);
    if (requirement.isEmpty) return ApiAuth(type: ApiAuthType.none);
    sawRequirement = true;
    final names = requirement.keys.toList();
    for (final schemeName in names) {
      final schemeRaw = schemes[schemeName];
      if (schemeRaw == null) {
        warnings.add('$context: unknown security scheme "$schemeName".');
        continue;
      }
      final scheme = resolver.resolve(
        schemeRaw,
        context: '$context security scheme "$schemeName"',
      );
      if (scheme == null) continue;
      final auth = _authForScheme(scheme, schemeName, warnings, context);
      if (auth == null) continue;
      if (names.length > 1) {
        warnings.add(
          '$context: multiple security schemes; only "$schemeName" was '
          'applied.',
        );
      }
      return auth;
    }
  }
  if (sawRequirement) {
    warnings.add(
      '$context: no supported security scheme; auth left unchanged.',
    );
  }
  return null;
}

ApiAuth? _authForScheme(
  Map<String, dynamic> scheme,
  String name,
  _WarningLog warnings,
  String context,
) {
  final type = _text(scheme['type']).toLowerCase();
  switch (type) {
    case 'http':
      final httpScheme = _text(scheme['scheme']).toLowerCase();
      if (httpScheme == 'basic') return ApiAuth(type: ApiAuthType.basic);
      if (httpScheme == 'bearer') return ApiAuth(type: ApiAuthType.bearer);
      warnings.add(
        '$context: HTTP auth scheme "$httpScheme" is not supported; skipped.',
      );
      return null;
    case 'apikey':
      final keyName = _text(scheme['name']).trim();
      final location = _text(scheme['in']).toLowerCase();
      if (keyName.isEmpty) {
        warnings.add('$context: API-key scheme "$name" has no name; skipped.');
        return null;
      }
      if (location == 'header') {
        return ApiAuth(
          type: ApiAuthType.apiKey,
          apiKeyName: keyName,
          apiKeyInHeader: true,
        );
      }
      if (location == 'query') {
        return ApiAuth(
          type: ApiAuthType.apiKey,
          apiKeyName: keyName,
          apiKeyInHeader: false,
        );
      }
      warnings.add(
        '$context: API-key scheme "$name" uses unsupported location '
        '"$location"; skipped.',
      );
      return null;
    case 'oauth2':
      warnings.add(
        '$context: OAuth 2.0 scheme "$name" was imported as a Bearer auth '
        'placeholder; set a token or configure OAuth 2.0.',
      );
      return ApiAuth(type: ApiAuthType.bearer);
    case 'openidconnect':
      warnings.add(
        '$context: OpenID Connect scheme "$name" is not supported; skipped.',
      );
      return null;
    case 'mutualtls':
      warnings.add('$context: mutual TLS is not supported; skipped.');
      return null;
    default:
      warnings.add(
        '$context: security scheme "$name" has unsupported type "$type".',
      );
      return null;
  }
}

/// Encode a form component but keep `{{variable}}` markers readable so the
/// variable resolver can still substitute them at send time.
String _encodeFormComponent(String value) {
  if (!value.contains('{{')) return Uri.encodeQueryComponent(value);
  return Uri.encodeQueryComponent(value)
      .replaceAll('%7B%7B', '{{')
      .replaceAll('%7D%7D', '}}');
}

String _prettyJson(Object? value) {
  try {
    return const JsonEncoder.withIndent('  ').convert(value);
  } catch (_) {
    return '$value';
  }
}

bool _looksLikeBase64(String value) {
  if (value.isEmpty || value.length % 4 != 0) return false;
  if (!RegExp(r'^[A-Za-z0-9+/]+={0,2}$').hasMatch(value)) return false;
  try {
    base64Decode(value);
    return true;
  } catch (_) {
    return false;
  }
}

String? _stringValue(Object? value) {
  if (value == null) return null;
  if (value is String) return value;
  if (value is num || value is bool) return '$value';
  try {
    return jsonEncode(value);
  } catch (_) {
    return '$value';
  }
}

String _text(Object? value, [String fallback = '']) =>
    value is String ? value : (value == null ? fallback : '$value');

bool _boolean(Object? value, [bool fallback = false]) {
  if (value is bool) return value;
  if (value is num) return value != 0;
  if (value is String) {
    final lower = value.toLowerCase();
    if (lower == 'true' || lower == '1') return true;
    if (lower == 'false' || lower == '0') return false;
  }
  return fallback;
}

Map<String, dynamic> _map(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) return Map<String, dynamic>.from(value);
  return const {};
}

List<dynamic> _list(Object? value) => value is List ? value : const [];

class _WarningLog {
  final List<String> _items = [];
  final Set<String> _seen = {};
  var _dropped = 0;

  void add(String message) {
    if (!_seen.add(message)) return;
    if (_items.length >= openApiMaxWarnings) {
      _dropped++;
      return;
    }
    _items.add(message);
  }

  List<String> finish() {
    if (_dropped == 0) return List.unmodifiable(_items);
    return List.unmodifiable([
      ..._items,
      '$_dropped further warnings were dropped.',
    ]);
  }
}

class _DocLimitExceeded implements Exception {
  const _DocLimitExceeded();
}

class _RefResolver {
  _RefResolver(this.root, this.warnings);

  final Map<String, dynamic> root;
  final _WarningLog warnings;
  int _docNodeBudget = 250000;

  Map<String, dynamic>? resolve(Object? node, {required String context}) =>
      _resolve(node, <String>{}, 0, context);

  /// Deep-copy [node] while expanding local `$ref`s for saved documentation.
  ///
  /// Cyclic or overly deep refs stay as `$ref` objects; external refs are left
  /// untouched; the shared node budget bounds pathological expansion.
  Object? resolveDeeply(Object? node, {int depth = 0, Set<String>? visiting}) {
    if (--_docNodeBudget < 0) throw const _DocLimitExceeded();
    if (depth > 24) return node;
    if (node is Map) {
      final map = Map<String, dynamic>.from(node);
      final reference = map[r'$ref'];
      if (reference is String && reference.startsWith('#/')) {
        if (depth >= 20) return map;
        final seen = visiting ?? <String>{};
        if (!seen.add(reference)) return map;
        try {
          final target = _lookup(reference);
          if (target == null) return map;
          final resolved = resolveDeeply(
            target,
            depth: depth + 1,
            visiting: seen,
          );
          final siblings = Map<String, dynamic>.from(map)..remove(r'$ref');
          final resolvedSiblings = resolveDeeply(
            siblings,
            depth: depth + 1,
            visiting: seen,
          );
          if (resolved is Map) {
            return {
              ...Map<String, dynamic>.from(resolved),
              if (resolvedSiblings is Map)
                ...Map<String, dynamic>.from(resolvedSiblings),
            };
          }
          return resolved;
        } finally {
          seen.remove(reference);
        }
      }
      return {
        for (final entry in map.entries)
          entry.key: resolveDeeply(
            entry.value,
            depth: depth + 1,
            visiting: visiting,
          ),
      };
    }
    if (node is List) {
      return [
        for (final item in node)
          resolveDeeply(item, depth: depth + 1, visiting: visiting),
      ];
    }
    return node;
  }

  Map<String, dynamic>? _resolve(
    Object? node,
    Set<String> seen,
    int depth,
    String context,
  ) {
    if (node is! Map) return null;
    final map = Map<String, dynamic>.from(node);
    final reference = map[r'$ref'];
    if (reference == null) return map;
    final siblings = Map<String, dynamic>.from(map)..remove(r'$ref');
    if (reference is! String || reference.isEmpty) {
      warnings.add('$context: invalid \$ref; ignored.');
      return siblings.isEmpty ? null : siblings;
    }
    if (!reference.startsWith('#/')) {
      warnings.add(
        '$context: external \$ref "$reference" cannot be resolved offline; '
        'skipped.',
      );
      return siblings.isEmpty ? null : siblings;
    }
    if (depth >= _maxRefDepth) {
      warnings.add('$context: \$ref chain is too deep; stopped.');
      return siblings.isEmpty ? null : siblings;
    }
    if (!seen.add(reference)) {
      warnings.add('$context: cyclic \$ref "$reference"; stopped.');
      return siblings.isEmpty ? null : siblings;
    }
    final target = _lookup(reference);
    if (target == null) {
      warnings.add('$context: unresolved \$ref "$reference".');
      return siblings.isEmpty ? null : siblings;
    }
    final resolved = _resolve(target, seen, depth + 1, context);
    if (resolved == null) return siblings.isEmpty ? null : siblings;
    return {...resolved, ...siblings};
  }

  Object? _lookup(String reference) {
    if (reference == '#') return root;
    if (!reference.startsWith('#/')) return null;
    Object? current = root;
    for (final rawPart in reference.substring(2).split('/')) {
      final part = rawPart.replaceAll('~1', '/').replaceAll('~0', '~');
      if (current is Map) {
        if (!current.containsKey(part)) return null;
        current = current[part];
      } else if (current is List) {
        final index = int.tryParse(part);
        if (index == null || index < 0 || index >= current.length) {
          return null;
        }
        current = current[index];
      } else {
        return null;
      }
    }
    return current;
  }
}
