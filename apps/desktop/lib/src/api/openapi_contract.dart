/// Lightweight OpenAPI 3 contract checks for a captured exchange.
///
/// This is a technical validator, not a security or compliance audit. It
/// matches the captured method/path to a documented operation, checks required
/// parameters and validates JSON bodies against a practical JSON-Schema
/// subset (`type`, `required`, `properties`, `items`, `enum`, `allOf`,
/// `anyOf`, `oneOf`, `nullable` and local `$ref`s).
library;

import 'dart:convert';

import 'package:yaml/yaml.dart';

enum ContractSeverity { info, warning, error }

class ContractFinding {
  const ContractFinding({
    required this.title,
    required this.detail,
    required this.severity,
  });

  final String title;
  final String detail;
  final ContractSeverity severity;
}

class ContractRequest {
  const ContractRequest({
    required this.method,
    required this.url,
    required this.status,
    this.requestHeaders = const {},
    this.responseHeaders = const {},
    this.requestBody,
    this.responseBody,
  });

  final String method;
  final String url;
  final int status;
  final Map<String, String> requestHeaders;
  final Map<String, String> responseHeaders;
  final String? requestBody;
  final String? responseBody;
}

class ContractValidation {
  const ContractValidation({
    required this.specTitle,
    required this.operation,
    required this.findings,
  });

  final String specTitle;
  final String? operation;
  final List<ContractFinding> findings;

  bool get matched => operation != null;
  bool get clean => findings.isEmpty;
}

class OpenApiContract {
  OpenApiContract._(this._root, this.title, this.version);

  factory OpenApiContract.parse(String document) {
    final trimmed = document.trim();
    if (trimmed.isEmpty) {
      throw const FormatException('OpenAPI document is empty.');
    }
    Object? decoded;
    if (trimmed.startsWith('{')) {
      try {
        decoded = jsonDecode(trimmed);
      } catch (error) {
        throw FormatException('OpenAPI document is not valid JSON: $error');
      }
    } else {
      try {
        decoded = loadYaml(trimmed);
      } catch (error) {
        throw FormatException('OpenAPI document is not valid YAML: $error');
      }
    }
    final root = _asMap(decoded);
    final version = _text(root['openapi']).trim();
    if (version.isEmpty || !version.startsWith('3.')) {
      throw const FormatException(
        'Not an OpenAPI 3 document (missing or unsupported "openapi" field).',
      );
    }
    final info = _asMap(root['info']);
    final title = _text(info['title']).trim();
    return OpenApiContract._(
      root,
      title.isEmpty ? 'OpenAPI document' : title,
      version,
    );
  }

  final Map<String, dynamic> _root;
  final String title;
  final String version;

  ContractValidation validate(ContractRequest request) {
    final findings = <ContractFinding>[];
    final uri = Uri.tryParse(request.url);
    if (uri == null) {
      return ContractValidation(
        specTitle: title,
        operation: null,
        findings: const [
          ContractFinding(
            title: 'Invalid request URL',
            detail: 'The captured URL could not be parsed.',
            severity: ContractSeverity.error,
          ),
        ],
      );
    }

    final paths = _asMap(_root['paths']);
    final candidates = _pathCandidates(uri.path);
    String? matchedTemplate;
    Map<String, dynamic> pathItem = const {};
    for (final entry in paths.entries) {
      if (entry.key.startsWith('x-')) continue;
      for (final candidate in candidates) {
        if (_pathMatches(entry.key, candidate)) {
          matchedTemplate = entry.key;
          pathItem = _resolve(_asMap(entry.value));
          break;
        }
      }
      if (matchedTemplate != null) break;
    }
    if (matchedTemplate == null) {
      return ContractValidation(
        specTitle: title,
        operation: null,
        findings: [
          ContractFinding(
            title: 'Path not documented',
            detail:
                'No OpenAPI path matches ${uri.path}. Check the base URL and '
                'API version.',
            severity: ContractSeverity.error,
          ),
        ],
      );
    }

    final method = request.method.toLowerCase();
    final operation = _resolve(_asMap(pathItem[method]));
    if (operation.isEmpty) {
      return ContractValidation(
        specTitle: title,
        operation: null,
        findings: [
          ContractFinding(
            title: 'Method not documented',
            detail:
                '${request.method.toUpperCase()} $matchedTemplate is not in '
                'the OpenAPI document.',
            severity: ContractSeverity.error,
          ),
        ],
      );
    }
    final label = '${request.method.toUpperCase()} $matchedTemplate';

    _checkRequiredParameters(
      pathItem,
      operation,
      uri,
      request.requestHeaders,
      findings,
    );
    _checkRequestBody(operation, request, findings);
    _checkResponse(operation, request, findings);

    return ContractValidation(
      specTitle: title,
      operation: label,
      findings: findings,
    );
  }

  List<String> _pathCandidates(String path) {
    final result = <String>[path];
    for (final server in _asList(_root['servers'])) {
      final url = _text(_asMap(server)['url']);
      final serverPath = Uri.tryParse(url)?.path ?? '';
      if (serverPath.isEmpty || serverPath == '/') continue;
      if (path.startsWith(serverPath)) {
        final stripped = path.substring(serverPath.length);
        result.add(stripped.isEmpty ? '/' : stripped);
      }
    }
    return result;
  }

  bool _pathMatches(String template, String path) {
    if (template == path) return true;
    final segments = template.split('/');
    final pattern = segments
        .map((segment) {
          if (segment.startsWith('{') && segment.endsWith('}')) return '[^/]+';
          return RegExp.escape(segment);
        })
        .join('/');
    return RegExp('^$pattern\$').hasMatch(path);
  }

  void _checkRequiredParameters(
    Map<String, dynamic> pathItem,
    Map<String, dynamic> operation,
    Uri uri,
    Map<String, String> headers,
    List<ContractFinding> findings,
  ) {
    final parameters = <Map<String, dynamic>>[
      for (final item in _asList(pathItem['parameters']))
        _resolve(_asMap(item)),
      for (final item in _asList(operation['parameters']))
        _resolve(_asMap(item)),
    ];
    final lowerHeaders = {
      for (final entry in headers.entries) entry.key.toLowerCase(): entry.value,
    };
    for (final parameter in parameters) {
      if (parameter['required'] != true) continue;
      final location = _text(parameter['in']);
      final name = _text(parameter['name']);
      if (name.isEmpty) continue;
      final present = switch (location) {
        'query' => uri.queryParametersAll.containsKey(name),
        'header' => lowerHeaders.containsKey(name.toLowerCase()),
        'path' => true,
        'cookie' => false,
        _ => true,
      };
      if (!present) {
        findings.add(
          ContractFinding(
            title: 'Missing required $location parameter',
            detail: '"$name" is required by the OpenAPI operation.',
            severity: ContractSeverity.error,
          ),
        );
      }
    }
  }

  void _checkRequestBody(
    Map<String, dynamic> operation,
    ContractRequest request,
    List<ContractFinding> findings,
  ) {
    if (request.requestBody == null || request.requestBody!.isEmpty) return;
    final requestBody = _resolve(_asMap(operation['requestBody']));
    if (requestBody.isEmpty) {
      findings.add(
        const ContractFinding(
          title: 'Request body not documented',
          detail:
              'The captured request has a body but the operation documents no '
              'requestBody.',
          severity: ContractSeverity.warning,
        ),
      );
      return;
    }
    final content = _asMap(requestBody['content']);
    final contentType = _header(request.requestHeaders, 'content-type');
    final entry = _contentEntry(content, contentType);
    if (entry == null) {
      findings.add(
        ContractFinding(
          title: 'Request content type not documented',
          detail: contentType == null || contentType.isEmpty
              ? 'The request has no Content-Type and the operation documents no '
                    'matching media type.'
              : '"$contentType" is not documented for this operation.',
          severity: ContractSeverity.warning,
        ),
      );
      return;
    }
    final schema = _resolve(entry.schema);
    if (schema.isEmpty) return;
    final value = _parseBody(request.requestBody!, entry.mediaType);
    if (value == null) {
      findings.add(
        ContractFinding(
          title: 'Request body is not valid ${entry.mediaType}',
          detail: 'Could not parse the captured request body.',
          severity: ContractSeverity.error,
        ),
      );
      return;
    }
    _validateSchema(schema, value, 'request', findings, 0);
  }

  void _checkResponse(
    Map<String, dynamic> operation,
    ContractRequest request,
    List<ContractFinding> findings,
  ) {
    final responses = _asMap(operation['responses']);
    final statusKey = '${request.status}';
    final classKey = '${request.status ~/ 100}XX';
    final responseEntry =
        responses[statusKey] ?? responses[classKey] ?? responses['default'];
    if (responseEntry == null) {
      findings.add(
        ContractFinding(
          title: 'Status not documented',
          detail:
              'HTTP ${request.status} is not listed in the operation responses.',
          severity: ContractSeverity.warning,
        ),
      );
      return;
    }
    final response = _resolve(_asMap(responseEntry));
    final content = _asMap(response['content']);
    if (content.isEmpty) return;
    final contentType = _header(request.responseHeaders, 'content-type');
    final entry = _contentEntry(content, contentType);
    if (entry == null) {
      findings.add(
        ContractFinding(
          title: 'Response content type not documented',
          detail: contentType == null || contentType.isEmpty
              ? 'The response has no Content-Type and the operation documents '
                    'no matching media type.'
              : '"$contentType" is not documented for HTTP ${request.status}.',
          severity: ContractSeverity.warning,
        ),
      );
      return;
    }
    final schema = _resolve(entry.schema);
    if (schema.isEmpty || request.responseBody == null) return;
    final value = _parseBody(request.responseBody!, entry.mediaType);
    if (value == null) {
      findings.add(
        ContractFinding(
          title: 'Response body is not valid ${entry.mediaType}',
          detail: 'Could not parse the captured response body.',
          severity: ContractSeverity.error,
        ),
      );
      return;
    }
    _validateSchema(schema, value, 'response', findings, 0);
  }

  _ContentMatch? _contentEntry(
    Map<String, dynamic> content,
    String? contentType,
  ) {
    if (content.isEmpty) return null;
    final type = (contentType ?? '').toLowerCase().split(';').first.trim();
    if (type.isNotEmpty) {
      for (final entry in content.entries) {
        final candidate = entry.key.toLowerCase();
        if (candidate == type ||
            candidate == '*/*' ||
            (candidate.endsWith('/*') &&
                type.startsWith(
                  candidate.substring(0, candidate.length - 1),
                ))) {
          return _ContentMatch(
            entry.key,
            _asMap(_asMap(entry.value)['schema']),
          );
        }
      }
      return null;
    }
    final first = content.entries.first;
    return _ContentMatch(first.key, _asMap(_asMap(first.value)['schema']));
  }

  Object? _parseBody(String body, String mediaType) {
    final type = mediaType.toLowerCase();
    if (type.contains('json') || type.endsWith('+json')) {
      try {
        return jsonDecode(body);
      } catch (_) {
        return null;
      }
    }
    if (type.contains('x-www-form-urlencoded')) {
      try {
        return Uri.splitQueryString(body);
      } catch (_) {
        return null;
      }
    }
    return body;
  }

  void _validateSchema(
    Map<String, dynamic> schema,
    Object? value,
    String path,
    List<ContractFinding> findings,
    int depth,
  ) {
    if (depth > 32) return;
    if (schema.isEmpty) return;
    final nullable = schema['nullable'] == true && value == null;
    if (nullable) return;

    final allOf = _asList(schema['allOf']);
    for (final item in allOf) {
      _validateSchema(_resolve(_asMap(item)), value, path, findings, depth + 1);
    }
    final anyOf = _asList(schema['anyOf']);
    if (anyOf.isNotEmpty && !_anySchemaPasses(anyOf, value, depth)) {
      findings.add(
        ContractFinding(
          title: 'Value does not match any allowed schema',
          detail: 'Path: $path.',
          severity: ContractSeverity.error,
        ),
      );
    }
    final oneOf = _asList(schema['oneOf']);
    if (oneOf.isNotEmpty && !_anySchemaPasses(oneOf, value, depth)) {
      findings.add(
        ContractFinding(
          title: 'Value does not match any allowed schema',
          detail: 'Path: $path.',
          severity: ContractSeverity.error,
        ),
      );
    }

    final types = _typeNames(schema['type']).toList();
    if (types.isEmpty &&
        (schema['properties'] != null || schema['required'] != null)) {
      types.add('object');
    }
    if (types.isEmpty && schema['items'] != null) {
      types.add('array');
    }
    if (types.isNotEmpty && !types.any((type) => _matchesType(type, value))) {
      findings.add(
        ContractFinding(
          title: 'Unexpected type',
          detail:
              'Path: $path. Expected ${types.join(' or ')}, got '
              '${_typeOf(value)}.',
          severity: ContractSeverity.error,
        ),
      );
      return;
    }

    final enumValues = _asList(schema['enum']);
    if (enumValues.isNotEmpty && !enumValues.contains(value)) {
      findings.add(
        ContractFinding(
          title: 'Value not in enum',
          detail: 'Path: $path. Got ${jsonEncode(value)}.',
          severity: ContractSeverity.error,
        ),
      );
    }

    if (types.contains('object') && value is Map) {
      final properties = _asMap(schema['properties']);
      final required = _asList(schema['required'])
          .map((name) => _text(name))
          .where((name) => name.isNotEmpty);
      for (final name in required) {
        if (!value.containsKey(name)) {
          findings.add(
            ContractFinding(
              title: 'Missing required property',
              detail: 'Path: $path.$name is required by the schema.',
              severity: ContractSeverity.error,
            ),
          );
        }
      }
      for (final entry in properties.entries) {
        if (!value.containsKey(entry.key)) continue;
        _validateSchema(
          _resolve(_asMap(entry.value)),
          value[entry.key],
          '$path.${entry.key}',
          findings,
          depth + 1,
        );
      }
    }

    if (types.contains('array') && value is List) {
      final items = _resolve(_asMap(schema['items']));
      for (var index = 0; index < value.length; index++) {
        _validateSchema(
          items,
          value[index],
          '$path[$index]',
          findings,
          depth + 1,
        );
      }
    }
  }

  bool _anySchemaPasses(List<dynamic> schemas, Object? value, int depth) {
    for (final item in schemas) {
      final findings = <ContractFinding>[];
      _validateSchema(
        _resolve(_asMap(item)),
        value,
        'value',
        findings,
        depth + 1,
      );
      if (findings.isEmpty) return true;
    }
    return false;
  }

  Map<String, dynamic> _resolve(Map<String, dynamic> node) {
    var current = node;
    for (var depth = 0; depth < 32; depth++) {
      final ref = _text(current[r'$ref']);
      if (!ref.startsWith('#/')) return current;
      Object? target = _root;
      for (final part in ref.substring(2).split('/')) {
        final decoded = part.replaceAll('~1', '/').replaceAll('~0', '~');
        if (target is! Map) return const {};
        target = target[decoded];
      }
      current = _asMap(target);
      if (current.isEmpty) return current;
    }
    return current;
  }
}

String? _header(Map<String, String> headers, String name) {
  final lower = name.toLowerCase();
  for (final entry in headers.entries) {
    if (entry.key.toLowerCase() == lower) return entry.value;
  }
  return null;
}

Map<String, dynamic> _asMap(Object? value) {
  if (value is Map) {
    return {
      for (final entry in value.entries)
        '${entry.key}': _jsonValue(entry.value),
    };
  }
  return const {};
}

List<dynamic> _asList(Object? value) {
  if (value is List) return value.map(_jsonValue).toList(growable: false);
  return const [];
}

Object? _jsonValue(Object? value) {
  if (value is YamlMap || value is Map) return _asMap(value);
  if (value is YamlList || value is List) return _asList(value);
  return value;
}

String _text(Object? value) => value == null ? '' : '$value';

List<String> _typeNames(Object? value) {
  if (value is String && value.isNotEmpty) return [value];
  if (value is List) {
    return value
        .map((item) => '$item')
        .where((item) => item.isNotEmpty)
        .toList();
  }
  return const [];
}

bool _matchesType(String type, Object? value) {
  return switch (type) {
    'object' => value is Map,
    'array' => value is List,
    'string' => value is String,
    'integer' => value is int,
    'number' => value is num,
    'boolean' => value is bool,
    'null' => value == null,
    _ => true,
  };
}

String _typeOf(Object? value) {
  if (value == null) return 'null';
  if (value is Map) return 'object';
  if (value is List) return 'array';
  if (value is String) return 'string';
  if (value is bool) return 'boolean';
  if (value is int) return 'integer';
  if (value is num) return 'number';
  return value.runtimeType.toString();
}

class _ContentMatch {
  const _ContentMatch(this.mediaType, this.schema);

  final String mediaType;
  final Map<String, dynamic> schema;
}
