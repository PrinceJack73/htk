/// Bruno request import.
///
/// Supports both single-request shapes:
///
/// * Classic `.bru` request documents (`meta { ... }`, `get { ... }`, etc.).
/// * Bruno OpenCollection YAML single-request documents (`info`, `http`, ...).
///
/// The importer never touches the filesystem or network. Empty, malformed or
/// unsupported documents throw a [FormatException]; recoverable fields become
/// warnings where practical.
library;

import 'dart:convert';

import 'package:yaml/yaml.dart';

import 'api_models.dart';

/// Collection name used when the caller does not supply one.
const String defaultBrunoCollectionName = 'Imported Bruno requests';

class BrunoImportResult {
  BrunoImportResult({required this.collection, List<String>? warnings})
    : warnings = warnings ?? [];

  final ApiCollection collection;
  final List<String> warnings;

  int get requestCount => collection.requests.length;
}

/// True when [source] looks like a Bruno `.bru` request or an OpenCollection
/// YAML single-request document. Never throws.
bool looksLikeBrunoDocument(String source) {
  try {
    final trimmed = source.trim();
    if (trimmed.isEmpty) return false;
    if (_looksLikeBruDocumentText(trimmed)) return true;
    return _looksLikeOpenCollectionYaml(trimmed);
  } catch (_) {
    return false;
  }
}

/// Parse a Bruno `.bru` request or OpenCollection YAML request document into
/// a single-request collection.
BrunoImportResult importBrunoRequest(
  String document, {
  String fallbackName = defaultBrunoCollectionName,
}) {
  final normalized = document.replaceFirst('\uFEFF', '');
  if (normalized.trim().isEmpty) {
    throw const FormatException(
      'The Bruno request is empty. Paste a .bru or OpenCollection YAML request.',
    );
  }
  final collectionName = fallbackName.trim().isEmpty
      ? defaultBrunoCollectionName
      : fallbackName.trim();
  if (_hasBruBlockHeader(normalized)) {
    return _importBruDocument(normalized, collectionName);
  }
  return _importOpenCollectionYaml(normalized, collectionName);
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

const Set<String> _bruMethods = {
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
};

final RegExp _bruBlockHeader = RegExp(
  // A .bru block header is a line ending in `{` (e.g. `get {`). Requiring the
  // brace to end the line keeps `.http` lines like `GET {{base}}/ping` from
  // being misdetected as Bruno method blocks.
  r'^[ \t]*([A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*)[ \t]*\{[ \t\r]*$',
  multiLine: true,
);
final RegExp _bruUrlLine = RegExp(
  r'^[ \t]*url[ \t]*:',
  multiLine: true,
  caseSensitive: false,
);

bool _hasBruBlockHeader(String source) => _bruBlockHeader.hasMatch(source);

bool _looksLikeBruDocumentText(String source) {
  final hasNamedBlock = _bruBlockHeader.allMatches(source).any((match) {
    final name = match.group(1)!.toLowerCase();
    return name == 'meta' || _bruMethods.contains(name);
  });
  if (!hasNamedBlock) return false;
  final hasMethodBlock = _bruBlockHeader
      .allMatches(source)
      .any((match) => _bruMethods.contains(match.group(1)!.toLowerCase()));
  return hasMethodBlock || _bruUrlLine.hasMatch(source);
}

bool _looksLikeOpenCollectionYaml(String source) {
  Object? raw;
  try {
    raw = loadYaml(source);
  } catch (_) {
    return false;
  }
  if (raw is! Map) return false;
  final root = _mapValue(raw);
  if (_looksLikeOpenApiRoot(root)) return false;
  final http = root['http'];
  if (http is! Map) return false;
  final httpMap = _mapValue(http);
  if (httpMap['method'] != null || httpMap['url'] != null) return true;
  final info = root['info'];
  if (info is! Map) return false;
  final type = _stringValue(_mapValue(info)['type']).trim().toLowerCase();
  return type == 'http' || type == 'graphql';
}

bool _looksLikeOpenApiRoot(Map<String, dynamic> root) =>
    root.containsKey('openapi') ||
    root.containsKey('swagger') ||
    root.containsKey('paths');

// ---------------------------------------------------------------------------
// Classic .bru request parser
// ---------------------------------------------------------------------------

class _BruBlock {
  _BruBlock({required this.name, required this.lines});

  final String name;
  final List<String> lines;
}

class _BraceTracker {
  int depth = 0;
  bool _inString = false;
  bool _escaped = false;

  void addLine(String line) {
    for (var index = 0; index < line.length; index++) {
      final char = line[index];
      if (_inString) {
        if (_escaped) {
          _escaped = false;
        } else if (char == r'\') {
          _escaped = true;
        } else if (char == '"') {
          _inString = false;
        }
      } else if (char == '"') {
        _inString = true;
      } else if (char == '{' || char == '[') {
        depth++;
      } else if (char == '}' || char == ']') {
        if (depth > 0) depth--;
      }
    }
    // JSON strings do not span lines; reset to stay recoverable on bad input.
    _inString = false;
    _escaped = false;
  }
}

List<_BruBlock> _parseBruBlocks(String document) {
  final lines = document
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n')
      .split('\n');
  final header = RegExp(
    r'^([ \t]*)([A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*)[ \t]*\{(.*)$',
  );
  final blocks = <_BruBlock>[];
  var index = 0;
  while (index < lines.length) {
    final raw = lines[index];
    final trimmed = raw.trim();
    if (trimmed.isEmpty || _isCommentLine(trimmed)) {
      index++;
      continue;
    }
    final match = header.firstMatch(raw);
    if (match == null) {
      throw FormatException(
        'Malformed Bruno document: expected a block header at line '
        '${index + 1}.',
      );
    }
    final indent = match.group(1)!.length;
    final name = match.group(2)!;
    final lowerName = name.toLowerCase();
    final rest = match.group(3)!.trim();
    index++;
    if (rest.endsWith('}')) {
      final inner = rest.substring(0, rest.length - 1).trim();
      blocks.add(_BruBlock(name: name, lines: inner.isEmpty ? [] : [inner]));
      continue;
    }
    if (rest.isNotEmpty && !rest.startsWith('#') && !rest.startsWith('//')) {
      throw FormatException(
        'Malformed Bruno block "$name" at line $index: unexpected text after '
        'the opening brace.',
      );
    }
    final content = <String>[];
    final trackBraces =
        lowerName == 'body:json' || lowerName == 'body:graphql:vars';
    final tracker = _BraceTracker();
    var closed = false;
    while (index < lines.length) {
      final line = lines[index];
      final lineTrimmed = line.trim();
      if (lineTrimmed == '}') {
        if (trackBraces && tracker.depth > 0) {
          content.add(line);
          tracker.addLine(line);
          index++;
          continue;
        }
        final lineIndent = line.length - line.trimLeft().length;
        if (lineIndent <= indent) {
          closed = true;
          index++;
          break;
        }
      }
      content.add(line);
      if (trackBraces) tracker.addLine(line);
      index++;
    }
    if (!closed) {
      throw FormatException('Unterminated Bruno block "$name".');
    }
    blocks.add(_BruBlock(name: name, lines: content));
  }
  return blocks;
}

BrunoImportResult _importBruDocument(String document, String collectionName) {
  final warnings = <String>[];
  final blocks = _parseBruBlocks(document);
  if (blocks.isEmpty) {
    throw const FormatException(
      'Document is not a Bruno request (no request blocks were found).',
    );
  }

  _BruBlock? methodBlock;
  for (final block in blocks) {
    if (_bruMethods.contains(block.name.toLowerCase())) {
      if (methodBlock == null) {
        methodBlock = block;
      } else {
        warnings.add(
          'The .bru document contains multiple HTTP method blocks; only '
          '"${methodBlock.name}" was imported.',
        );
      }
    }
  }
  if (methodBlock == null) {
    throw const FormatException(
      'Document is not a Bruno request (missing an HTTP method block such as '
      '"get { ... }").',
    );
  }

  final blocksByName = <String, List<String>>{};
  for (final block in blocks) {
    blocksByName.putIfAbsent(block.name.toLowerCase(), () => block.lines);
  }

  for (final block in blocks) {
    final lower = block.name.toLowerCase();
    if (_isKnownBruBlock(lower)) continue;
    if (_isHarmlessBruBlock(lower)) continue;
    warnings.add('Ignored unsupported Bruno block "${block.name}".');
  }

  final methodEntries = _keyValues(methodBlock.lines);
  final rawUrl = _firstKeyValue(methodEntries, 'url')?.trim() ?? '';
  if (rawUrl.isEmpty) {
    throw const FormatException('Bruno request has no URL.');
  }

  var url = rawUrl;
  for (final (key, value) in _keyValues(
    blocksByName['params:path'] ?? const <String>[],
  )) {
    if (key.isEmpty || value.isEmpty) continue;
    url = _substitutePathParam(url, key, value);
  }

  final (baseUrl, inlineQuery) = splitUrlQuery(url);
  final params = <ApiKeyValue>[...inlineQuery];
  for (final (key, value) in _keyValues(
    blocksByName['params:query'] ?? const <String>[],
  )) {
    if (key.isEmpty) continue;
    params.add(ApiKeyValue(key: key, value: value));
  }

  final headers = <ApiKeyValue>[];
  for (final (key, value) in _keyValues(
    blocksByName['headers'] ?? const <String>[],
  )) {
    final lowerKey = key.toLowerCase();
    if (key.isEmpty || lowerKey == 'host' || lowerKey == 'content-length') {
      continue;
    }
    headers.add(ApiKeyValue(key: key, value: value));
  }

  final declaredBody = _firstKeyValue(methodEntries, 'body');
  final body = _parseBruBody(
    blocks: blocksByName,
    declaredBody: declaredBody,
    headers: headers,
    warnings: warnings,
  );

  final auth = _parseBruAuth(
    blocks: blocks,
    directive: _firstKeyValue(methodEntries, 'auth'),
    warnings: warnings,
  );

  var requestName = '';
  for (final (key, value) in _keyValues(
    blocksByName['meta'] ?? const <String>[],
  )) {
    if (key.toLowerCase() == 'name' && value.trim().isNotEmpty) {
      requestName = value.trim();
      break;
    }
  }
  if (requestName.isEmpty) {
    requestName = _fallbackRequestName(baseUrl);
  }

  final request = ApiRequest(
    name: requestName,
    spec: ApiRequestSpec(
      method: methodBlock.name.toUpperCase(),
      url: baseUrl,
      headers: headers,
      body: body,
    ),
    params: params,
    auth: auth,
  );
  return BrunoImportResult(
    collection: ApiCollection(name: collectionName, items: [request]),
    warnings: warnings,
  );
}

bool _isKnownBruBlock(String lower) {
  if (lower == 'meta' ||
      lower == 'headers' ||
      lower == 'params:query' ||
      lower == 'params:path' ||
      lower == 'graphql' ||
      lower == 'body:json' ||
      lower == 'body:text' ||
      lower == 'body:xml' ||
      lower == 'body:form-urlencoded' ||
      lower == 'body:multipart-form' ||
      lower == 'body:graphql' ||
      lower == 'body:graphql:vars') {
    return true;
  }
  if (_bruMethods.contains(lower)) return true;
  // Auth blocks (supported or not) are handled by the auth parser so the
  // warning is emitted once with the auth type.
  return lower.startsWith('auth:');
}

bool _isHarmlessBruBlock(String lower) =>
    lower == 'script:pre-request' ||
    lower == 'script:post-response' ||
    lower == 'tests' ||
    lower == 'test' ||
    lower == 'assert' ||
    lower == 'assertions' ||
    lower == 'vars' ||
    lower == 'vars:pre-request' ||
    lower == 'vars:post-response' ||
    lower == 'docs' ||
    lower == 'doc' ||
    lower == 'examples' ||
    lower == 'example';

ApiBody _parseBruBody({
  required Map<String, List<String>> blocks,
  required String? declaredBody,
  required List<ApiKeyValue> headers,
  required List<String> warnings,
}) {
  final declared = declaredBody?.trim().toLowerCase() ?? '';
  if (declared == 'none') return ApiBody();

  String? resolveBlockName() {
    if (declared.isNotEmpty) {
      switch (declared) {
        case 'json':
        case 'text':
        case 'xml':
        case 'form-urlencoded':
        case 'multipart-form':
          return 'body:$declared';
        case 'graphql':
          return blocks.containsKey('body:graphql')
              ? 'body:graphql'
              : 'graphql';
        default:
          return null;
      }
    }
    for (final candidate in const [
      'body:json',
      'body:text',
      'body:xml',
      'body:form-urlencoded',
      'body:multipart-form',
      'body:graphql',
      'graphql',
    ]) {
      if (blocks.containsKey(candidate)) return candidate;
    }
    return null;
  }

  if (declared.isNotEmpty &&
      declared != 'json' &&
      declared != 'text' &&
      declared != 'xml' &&
      declared != 'form-urlencoded' &&
      declared != 'multipart-form' &&
      declared != 'graphql') {
    warnings.add(
      'Unsupported Bruno body type "$declared"; the request was imported '
      'without a body.',
    );
    return ApiBody();
  }

  final blockName = resolveBlockName();
  if (blockName == null) {
    if (declared == 'json') return ApiBody(mode: ApiBodyMode.json);
    if (declared == 'graphql') return ApiBody(mode: ApiBodyMode.graphql);
    return ApiBody();
  }
  final lines = blocks[blockName] ?? const <String>[];
  switch (blockName) {
    case 'body:json':
      return ApiBody(mode: ApiBodyMode.json, text: _blockText(lines).trim());
    case 'body:text':
      return ApiBody(mode: ApiBodyMode.raw, text: _blockText(lines));
    case 'body:xml':
      _ensureHeader(headers, 'Content-Type', 'application/xml');
      return ApiBody(mode: ApiBodyMode.raw, text: _blockText(lines));
    case 'body:form-urlencoded':
      final fields = <String>[];
      for (final (key, value) in _keyValues(lines)) {
        if (key.isEmpty) continue;
        fields.add(
          '${Uri.encodeQueryComponent(key)}='
          '${Uri.encodeQueryComponent(value)}',
        );
      }
      _ensureHeader(
        headers,
        'Content-Type',
        'application/x-www-form-urlencoded',
      );
      return ApiBody(mode: ApiBodyMode.raw, text: fields.join('&'));
    case 'body:multipart-form':
      final fields = <ApiMultipartField>[];
      for (final (key, value) in _keyValues(lines)) {
        if (key.isEmpty) continue;
        fields.add(_parseBruMultipartField(key, value));
      }
      return ApiBody(mode: ApiBodyMode.multipart, multipart: fields);
    case 'body:graphql':
    case 'graphql':
      final parsed = _parseBruGraphqlBlock(lines);
      var query = parsed.query;
      var variables = parsed.variables;
      final varsLines = blocks['body:graphql:vars'];
      if (varsLines != null) {
        final rawVars = _blockText(varsLines).trim();
        if (rawVars.isNotEmpty) variables = rawVars;
      }
      query = query.trim();
      return ApiBody(
        mode: ApiBodyMode.graphql,
        text: query,
        graphqlVariables: variables.trim(),
      );
    default:
      return ApiBody();
  }
}

ApiMultipartField _parseBruMultipartField(String key, String value) {
  const prefix = '@file(';
  if (!value.startsWith(prefix)) {
    return ApiMultipartField(name: key, value: value, isFile: false);
  }
  final close = value.lastIndexOf(')');
  String path;
  var rest = '';
  if (close >= prefix.length) {
    path = value.substring(prefix.length, close).trim();
    rest = value.substring(close + 1).trim();
  } else {
    path = value.substring(prefix.length).trim();
  }
  var filename = '';
  var contentType = '';
  for (final part in rest.split(';')) {
    final token = part.trim();
    if (token.isEmpty) continue;
    final equals = token.indexOf('=');
    final colon = token.indexOf(':');
    final separator = equals >= 0 ? equals : (colon >= 0 ? colon : -1);
    if (separator <= 0) continue;
    final name = token.substring(0, separator).trim().toLowerCase();
    final parameterValue = token.substring(separator + 1).trim();
    if (name == 'type' || name == 'content-type' || name == 'contenttype') {
      contentType = parameterValue;
    } else if (name == 'filename' || name == 'file-name' || name == 'name') {
      filename = parameterValue;
    }
  }
  return ApiMultipartField(
    name: key,
    path: path,
    filename: filename,
    contentType: contentType,
    isFile: true,
  );
}

({String query, String variables}) _parseBruGraphqlBlock(List<String> lines) {
  final text = _blockText(lines);
  final blockLines = text.split('\n');
  final markerPattern = RegExp(
    r'^\s*(query|variables)\s*:\s*(.*)$',
    caseSensitive: false,
  );
  final markers = <({int index, String key, String value})>[];
  for (var index = 0; index < blockLines.length; index++) {
    final match = markerPattern.firstMatch(blockLines[index]);
    if (match == null) continue;
    markers.add((
      index: index,
      key: match.group(1)!.toLowerCase(),
      value: match.group(2)!.trim(),
    ));
  }
  if (markers.isEmpty) {
    return (query: text.trim(), variables: '');
  }
  String sectionText(int markerIndex) {
    final marker = markers[markerIndex];
    final end = markerIndex + 1 < markers.length
        ? markers[markerIndex + 1].index
        : blockLines.length;
    final value = marker.value;
    if (value.isNotEmpty &&
        value != '|' &&
        value != '>' &&
        value != '|-' &&
        value != '>-') {
      return value;
    }
    return _blockText(blockLines.sublist(marker.index + 1, end)).trim();
  }

  final sections = <String, String>{};
  for (var index = 0; index < markers.length; index++) {
    sections[markers[index].key] = sectionText(index);
  }
  var query = sections['query'] ?? '';
  if (query.isEmpty) {
    final before = _blockText(blockLines.sublist(0, markers.first.index))
        .trim();
    if (before.isNotEmpty) query = before;
  }
  return (query: query, variables: sections['variables'] ?? '');
}

ApiAuth _parseBruAuth({
  required List<_BruBlock> blocks,
  required String? directive,
  required List<String> warnings,
}) {
  const supported = {'bearer', 'basic', 'apikey', 'digest'};
  const unsupported = {'awsv4', 'ntlm', 'oauth2', 'wsse'};
  var warnedUnsupported = false;
  void warnUnsupported(String type) {
    if (warnedUnsupported) return;
    warnedUnsupported = true;
    warnings.add(
      'Unsupported Bruno auth type "$type"; the request was imported without '
      'auth.',
    );
  }

  bool isUnsupported(String type) =>
      unsupported.any((item) => type == item || type.startsWith('$item:'));

  final authBlocks = <String, List<String>>{};
  for (final block in blocks) {
    final lower = block.name.toLowerCase();
    if (!lower.startsWith('auth:')) continue;
    authBlocks.putIfAbsent(lower.substring(5), () => block.lines);
  }

  final directiveLower = directive?.trim().toLowerCase() ?? '';
  if (isUnsupported(directiveLower)) {
    warnUnsupported(directiveLower);
    return ApiAuth(type: ApiAuthType.none);
  }
  if (directiveLower == 'none') return ApiAuth(type: ApiAuthType.none);
  if (directiveLower == 'inherit') return ApiAuth(type: ApiAuthType.inherit);
  if (directiveLower.isNotEmpty && !supported.contains(directiveLower)) {
    warnUnsupported(directiveLower);
    return ApiAuth(type: ApiAuthType.none);
  }

  String? selected;
  if (supported.contains(directiveLower)) {
    selected = directiveLower;
  } else {
    for (final block in blocks) {
      final lower = block.name.toLowerCase();
      if (!lower.startsWith('auth:')) continue;
      final type = lower.substring(5);
      if (supported.contains(type) || type == 'inherit' || type == 'none') {
        selected = type;
        break;
      }
      if (isUnsupported(type) || type.isNotEmpty) {
        warnUnsupported(type);
        return ApiAuth(type: ApiAuthType.none);
      }
    }
  }
  // An unsupported auth block may coexist with no directive line.
  if (selected == null) {
    for (final type in authBlocks.keys) {
      if (isUnsupported(type)) {
        warnUnsupported(type);
        return ApiAuth(type: ApiAuthType.none);
      }
    }
    return ApiAuth(type: ApiAuthType.none);
  }
  if (selected == 'none') return ApiAuth(type: ApiAuthType.none);
  if (selected == 'inherit') return ApiAuth(type: ApiAuthType.inherit);

  final entries = _keyValues(authBlocks[selected] ?? const <String>[]);
  String field(List<String> names) {
    for (final name in names) {
      final value = _firstKeyValue(entries, name);
      if (value != null) return value;
    }
    return '';
  }

  switch (selected) {
    case 'bearer':
      return ApiAuth(
        type: ApiAuthType.bearer,
        token: field(const ['token', 'accessToken', 'access_token']),
      );
    case 'basic':
      return ApiAuth(
        type: ApiAuthType.basic,
        username: field(const ['username', 'user']),
        password: field(const ['password', 'pass']),
      );
    case 'apikey':
      final placement = field(const ['placement', 'in', 'addTo']).toLowerCase();
      return ApiAuth(
        type: ApiAuthType.apiKey,
        apiKeyName: field(const ['key', 'name', 'apiKeyName']),
        apiKeyValue: field(const ['value', 'apiKeyValue']),
        apiKeyInHeader: placement != 'query',
      );
    case 'digest':
      return ApiAuth(
        type: ApiAuthType.digest,
        username: field(const ['username', 'user']),
        password: field(const ['password', 'pass']),
      );
    default:
      return ApiAuth(type: ApiAuthType.none);
  }
}

// ---------------------------------------------------------------------------
// OpenCollection YAML parser
// ---------------------------------------------------------------------------

BrunoImportResult _importOpenCollectionYaml(
  String document,
  String collectionName,
) {
  Object? raw;
  try {
    raw = loadYaml(document);
  } catch (error) {
    throw FormatException(
      'Bruno OpenCollection YAML could not be parsed: $error',
    );
  }
  if (raw == null) {
    throw const FormatException('The Bruno OpenCollection document is empty.');
  }
  final converted = _yamlToDart(raw, 0, [0]);
  if (converted is! Map) {
    throw const FormatException('Document is not a Bruno request.');
  }
  final root = _mapValue(converted);
  if (_looksLikeOpenApiRoot(root)) {
    throw const FormatException(
      'Document is not a Bruno request (it looks like OpenAPI).',
    );
  }
  final warnings = <String>[];

  final info = _mapValue(root['info']);
  final infoType = _stringValue(info['type']).trim().toLowerCase();
  if (infoType.isNotEmpty && infoType != 'http' && infoType != 'graphql') {
    throw FormatException(
      'Document is not a Bruno request (info.type "$infoType" is not a '
      'request).',
    );
  }
  final httpValue = root['http'];
  if (httpValue is! Map) {
    throw const FormatException(
      'Document is not a Bruno request (missing http block).',
    );
  }
  final http = _mapValue(httpValue);
  final rawUrl = _stringValue(http['url']).trim();
  if (rawUrl.isEmpty) {
    throw const FormatException(
      'Document is not a Bruno request (missing http.url).',
    );
  }

  var url = rawUrl;
  final params = <ApiKeyValue>[];
  for (final rawParam in _listValue(http['params'])) {
    if (rawParam is! Map) continue;
    final entry = _mapValue(rawParam);
    final name = _firstStringValue(entry, const ['name', 'key']).trim();
    if (name.isEmpty) continue;
    final value = _stringValue(entry['value']);
    final disabled = _flag(entry['disabled'], fallback: false);
    final type = _stringValue(entry['type']).trim().toLowerCase();
    if (type == 'path') {
      if (!disabled && value.isNotEmpty) {
        url = _substitutePathParam(url, name, value);
      }
      continue;
    }
    if (!disabled) {
      params.add(ApiKeyValue(key: name, value: value));
    } else {
      params.add(ApiKeyValue(key: name, value: value, enabled: false));
    }
  }
  final (baseUrl, inlineQuery) = splitUrlQuery(url);
  final allParams = <ApiKeyValue>[...inlineQuery, ...params];

  final headers = <ApiKeyValue>[];
  for (final rawHeader in _listValue(http['headers'])) {
    if (rawHeader is! Map) continue;
    final entry = _mapValue(rawHeader);
    final name = _firstStringValue(entry, const ['name', 'key']).trim();
    if (name.isEmpty) continue;
    headers.add(
      ApiKeyValue(
        key: name,
        value: _stringValue(entry['value']),
        enabled: !_flag(entry['disabled'], fallback: false),
      ),
    );
  }

  final body = _parseYamlBody(
    rawBody: http['body'],
    http: http,
    root: root,
    infoType: infoType,
    headers: headers,
    warnings: warnings,
  );
  final auth = _parseYamlAuth(http['auth'], warnings);
  final settings = _parseYamlSettings(root['settings']);

  var method = _stringValue(http['method']).trim().toUpperCase();
  if (method.isEmpty) {
    method = infoType == 'graphql' ? 'POST' : 'GET';
  }
  var requestName = _firstStringValue(info, const ['name']).trim();
  if (requestName.isEmpty) requestName = _fallbackRequestName(baseUrl);

  final request = ApiRequest(
    name: requestName,
    spec: ApiRequestSpec(
      method: method,
      url: baseUrl,
      headers: headers,
      body: body,
      settings: settings,
    ),
    params: allParams,
    auth: auth,
  );
  return BrunoImportResult(
    collection: ApiCollection(name: collectionName, items: [request]),
    warnings: warnings,
  );
}

ApiBody _parseYamlBody({
  required Object? rawBody,
  required Map<String, dynamic> http,
  required Map<String, dynamic> root,
  required String infoType,
  required List<ApiKeyValue> headers,
  required List<String> warnings,
}) {
  if (rawBody is String) {
    final trimmed = rawBody.trim().toLowerCase();
    if (trimmed.isEmpty || trimmed == 'none') return ApiBody();
    final text = rawBody;
    if (text.trimLeft().startsWith('{') || text.trimLeft().startsWith('[')) {
      return ApiBody(mode: ApiBodyMode.json, text: text);
    }
    return ApiBody(mode: ApiBodyMode.raw, text: text);
  }
  final bodyMap = rawBody is Map ? _mapValue(rawBody) : <String, dynamic>{};
  final rawType = _stringValue(bodyMap['type']).trim().toLowerCase();
  final type = rawType.replaceAll('_', '-');

  final hasGraphqlKeys =
      bodyMap.containsKey('query') || bodyMap.containsKey('variables');
  if (type == 'graphql' || (infoType == 'graphql' && hasGraphqlKeys)) {
    final parsed = _parseYamlGraphql(bodyMap);
    return ApiBody(
      mode: ApiBodyMode.graphql,
      text: parsed.query,
      graphqlVariables: parsed.variables,
    );
  }

  switch (type) {
    case '':
    case 'none':
      if (bodyMap.isEmpty) break;
      // Be tolerant of a body map without a type but with data.
      final data = bodyMap['data'];
      if (data != null && _stringValue(data).isNotEmpty) {
        final text = _bodyDataText(data);
        return ApiBody(
          mode:
              text.trimLeft().startsWith('{') || text.trimLeft().startsWith('[')
              ? ApiBodyMode.json
              : ApiBodyMode.raw,
          text: text,
        );
      }
      break;
    case 'json':
      return ApiBody(
        mode: ApiBodyMode.json,
        text: _bodyDataText(bodyMap['data']),
      );
    case 'text':
    case 'xml':
    case 'raw':
    case 'string':
      if (type == 'xml') {
        _ensureHeader(headers, 'Content-Type', 'application/xml');
      }
      return ApiBody(
        mode: ApiBodyMode.raw,
        text: _bodyDataText(bodyMap['data']),
      );
    case 'form-urlencoded':
    case 'x-www-form-urlencoded':
      _ensureHeader(
        headers,
        'Content-Type',
        'application/x-www-form-urlencoded',
      );
      final data = bodyMap['data'];
      String encoded;
      if (data is String) {
        encoded = data;
      } else if (data is List) {
        final fields = <String>[];
        for (final rawField in data) {
          if (rawField is! Map) continue;
          final field = _mapValue(rawField);
          if (_flag(field['disabled'], fallback: false)) continue;
          final name = _firstStringValue(field, const ['name', 'key']);
          if (name.isEmpty) continue;
          fields.add(
            '${Uri.encodeQueryComponent(name)}='
            '${Uri.encodeQueryComponent(_stringValue(field['value']))}',
          );
        }
        encoded = fields.join('&');
      } else if (data is Map) {
        final fields = <String>[];
        for (final entry in _mapValue(data).entries) {
          if (entry.key.isEmpty) continue;
          fields.add(
            '${Uri.encodeQueryComponent(entry.key)}='
            '${Uri.encodeQueryComponent(_stringValue(entry.value))}',
          );
        }
        encoded = fields.join('&');
      } else {
        encoded = _stringValue(data);
      }
      return ApiBody(mode: ApiBodyMode.raw, text: encoded);
    case 'multipart-form':
    case 'multipart':
    case 'formdata':
      final fields = <ApiMultipartField>[];
      final data = bodyMap['data'];
      if (data is List) {
        for (final rawField in data) {
          if (rawField is! Map) continue;
          final field = _mapValue(rawField);
          final name = _firstStringValue(field, const ['name', 'key']).trim();
          if (name.isEmpty) continue;
          final rawFieldType = _stringValue(field['type']).trim().toLowerCase();
          final path = _firstStringValue(field, const [
            'path',
            'filePath',
            'file_path',
            'file',
          ]).trim();
          final value = _stringValue(field['value']);
          final isMimeType = rawFieldType.contains('/');
          final isFile =
              rawFieldType == 'file' ||
              rawFieldType == 'binary' ||
              (rawFieldType.isEmpty && path.isNotEmpty && value.isEmpty) ||
              (isMimeType && path.isNotEmpty);
          var contentType = _firstStringValue(field, const [
            'contentType',
            'content_type',
            'content-type',
          ]).trim();
          if (contentType.isEmpty && isMimeType) contentType = rawFieldType;
          fields.add(
            ApiMultipartField(
              name: name,
              value: isFile ? '' : value,
              path: isFile ? path : '',
              filename: _firstStringValue(field, const [
                'filename',
                'fileName',
                'file_name',
              ]).trim(),
              contentType: contentType,
              isFile: isFile,
              enabled: !_flag(field['disabled'], fallback: false),
            ),
          );
        }
      }
      return ApiBody(mode: ApiBodyMode.multipart, multipart: fields);
    default:
      warnings.add('Unsupported Bruno body type "$rawType"; kept as raw text.');
      return ApiBody(
        mode: ApiBodyMode.raw,
        text: _bodyDataText(bodyMap['data']),
      );
  }

  if (infoType == 'graphql') {
    final topGraphql = root['graphql'];
    if (topGraphql is Map) {
      final graphqlMap = _mapValue(topGraphql);
      if (graphqlMap.containsKey('query') ||
          graphqlMap.containsKey('variables')) {
        final parsed = _parseYamlGraphql(graphqlMap);
        return ApiBody(
          mode: ApiBodyMode.graphql,
          text: parsed.query,
          graphqlVariables: parsed.variables,
        );
      }
    }
  }
  return ApiBody();
}

({String query, String variables}) _parseYamlGraphql(Map<String, dynamic> map) {
  final data = map['data'];
  var query = '';
  Object? variables = map['variables'];

  if (data is Map) {
    final dataMap = _mapValue(data);
    query = _firstStringValue(dataMap, const ['query']);
    if (dataMap.containsKey('variables')) {
      variables = dataMap['variables'];
    }
  } else if (data is String) {
    var parsedEnvelope = false;
    final trimmed = data.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        final decoded = jsonDecode(trimmed);
        if (decoded is Map &&
            (decoded.containsKey('query') ||
                decoded.containsKey('variables'))) {
          query = _stringValue(decoded['query']);
          if (decoded.containsKey('variables')) {
            variables = decoded['variables'];
          }
          parsedEnvelope = true;
        }
      } catch (_) {
        // Plain GraphQL query text.
      }
    }
    if (!parsedEnvelope) query = data;
  } else if (data == null) {
    query = _firstStringValue(map, const ['query']);
  } else {
    query = _stringValue(data);
  }
  if (query.isEmpty) {
    query = _firstStringValue(map, const ['query']);
  }
  return (query: query, variables: _formatGraphqlVariables(variables));
}

String _formatGraphqlVariables(Object? raw) {
  if (raw == null) return '';
  if (raw is String) return raw.trim();
  if (raw is Map || raw is List) {
    try {
      return const JsonEncoder.withIndent('  ').convert(raw);
    } catch (_) {
      return '$raw';
    }
  }
  return '$raw';
}

ApiAuth _parseYamlAuth(Object? raw, List<String> warnings) {
  if (raw is! Map) return ApiAuth(type: ApiAuthType.none);
  final map = _mapValue(raw);
  if (map.isEmpty) return ApiAuth(type: ApiAuthType.none);
  if (_flag(map['disabled'], fallback: false)) {
    return ApiAuth(type: ApiAuthType.none);
  }
  var type = _stringValue(map['type']).trim().toLowerCase();
  var normalized = _normalizeAuthKey(type);
  if (normalized.isEmpty) {
    for (final candidate in const [
      'bearer',
      'basic',
      'apikey',
      'digest',
      'inherit',
      'none',
    ]) {
      if (map.keys.any((key) => _normalizeAuthKey(key) == candidate)) {
        normalized = candidate;
        type = candidate;
        break;
      }
    }
  }
  if (normalized.isEmpty) return ApiAuth(type: ApiAuthType.none);

  var nested = <String, dynamic>{};
  for (final entry in map.entries) {
    if (_normalizeAuthKey(entry.key) == normalized && entry.value is Map) {
      nested = _mapValue(entry.value);
      break;
    }
  }

  String field(List<String> names) {
    for (final name in names) {
      final direct = _lookupMapValue(map, name);
      if (direct != null && direct is! Map && direct is! List) {
        final text = _stringValue(direct);
        if (text.isNotEmpty) return text;
      }
    }
    for (final name in names) {
      final value = _lookupMapValue(nested, name);
      if (value != null && value is! Map && value is! List) {
        final text = _stringValue(value);
        if (text.isNotEmpty) return text;
      }
    }
    return '';
  }

  switch (normalized) {
    case 'none':
      return ApiAuth(type: ApiAuthType.none);
    case 'inherit':
      return ApiAuth(type: ApiAuthType.inherit);
    case 'bearer':
      return ApiAuth(
        type: ApiAuthType.bearer,
        token: field(const ['token', 'accessToken', 'access_token']),
      );
    case 'basic':
      return ApiAuth(
        type: ApiAuthType.basic,
        username: field(const ['username', 'user']),
        password: field(const ['password', 'pass']),
      );
    case 'apikey':
      final placement = field(const ['placement', 'in', 'addTo', 'location'])
          .toLowerCase();
      return ApiAuth(
        type: ApiAuthType.apiKey,
        apiKeyName: field(const ['key', 'name', 'apiKeyName']),
        apiKeyValue: field(const ['value', 'apiKeyValue']),
        apiKeyInHeader: placement != 'query',
      );
    case 'digest':
      return ApiAuth(
        type: ApiAuthType.digest,
        username: field(const ['username', 'user']),
        password: field(const ['password', 'pass']),
      );
    default:
      warnings.add(
        'Unsupported Bruno auth type "$type"; the request was imported '
        'without auth.',
      );
      return ApiAuth(type: ApiAuthType.none);
  }
}

ApiSettings _parseYamlSettings(Object? raw) {
  final settings = ApiSettings();
  if (raw is! Map) return settings;
  final map = _mapValue(raw);
  final timeout = _optionalInt(
    _lookupMapValue(map, 'timeout') ??
        _lookupMapValue(map, 'timeoutMs') ??
        _lookupMapValue(map, 'timeout_ms'),
  );
  if (timeout != null && timeout > 0) {
    settings.timeoutMs = timeout.clamp(1, 600000);
  }
  final follow = _optionalBool(
    _lookupMapValue(map, 'followRedirects') ??
        _lookupMapValue(map, 'follow_redirects'),
  );
  if (follow != null) settings.followRedirects = follow;
  final maxRedirects = _optionalInt(
    _lookupMapValue(map, 'maxRedirects') ??
        _lookupMapValue(map, 'max_redirects'),
  );
  if (maxRedirects != null) {
    settings.maxRedirects = maxRedirects.clamp(0, 50);
  }
  return settings;
}

Object? _yamlToDart(Object? value, int depth, List<int> counter) {
  counter[0]++;
  if (counter[0] > 200000) {
    throw const FormatException('Bruno YAML document is too large to import.');
  }
  if (depth > 64) {
    throw const FormatException('Bruno YAML document is nested too deeply.');
  }
  if (value is Map) {
    final result = <String, dynamic>{};
    for (final entry in value.entries) {
      result['${entry.key}'] = _yamlToDart(entry.value, depth + 1, counter);
    }
    return result;
  }
  if (value is List) {
    return [for (final item in value) _yamlToDart(item, depth + 1, counter)];
  }
  if (value is num || value is bool || value is String || value == null) {
    return value;
  }
  return '$value';
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

String _normalizeAuthKey(String value) =>
    value.toLowerCase().replaceAll(RegExp(r'[-_\s]'), '');

Object? _lookupMapValue(Map<String, dynamic> map, String name) {
  if (map.containsKey(name)) return map[name];
  final normalized = _normalizeAuthKey(name);
  for (final entry in map.entries) {
    if (_normalizeAuthKey(entry.key) == normalized) return entry.value;
  }
  return null;
}

String _bodyDataText(Object? data) {
  if (data == null) return '';
  if (data is String) return data;
  if (data is Map || data is List) {
    try {
      return const JsonEncoder.withIndent('  ').convert(data);
    } catch (_) {
      return '$data';
    }
  }
  return '$data';
}

List<(String, String)> _keyValues(List<String> lines) {
  final entries = <(String, String)>[];
  for (final raw in lines) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty || _isCommentLine(trimmed)) continue;
    final colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    final key = trimmed.substring(0, colon).trim();
    final value = trimmed.substring(colon + 1).trim();
    if (key.isEmpty) continue;
    entries.add((key, value));
  }
  return entries;
}

String? _firstKeyValue(List<(String, String)> entries, String keyLower) {
  final target = keyLower.toLowerCase();
  for (final (key, value) in entries) {
    if (key.toLowerCase() == target) return value;
  }
  return null;
}

bool _isCommentLine(String trimmed) =>
    trimmed.startsWith('#') || trimmed.startsWith('//');

String _blockText(List<String> lines) {
  final cleaned = List<String>.of(lines);
  while (cleaned.isNotEmpty && cleaned.first.trim().isEmpty) {
    cleaned.removeAt(0);
  }
  while (cleaned.isNotEmpty && cleaned.last.trim().isEmpty) {
    cleaned.removeLast();
  }
  if (cleaned.isEmpty) return '';
  int? minIndent;
  for (final line in cleaned) {
    if (line.trim().isEmpty) continue;
    final indent = line.length - line.trimLeft().length;
    if (minIndent == null || indent < minIndent) minIndent = indent;
  }
  final cut = minIndent ?? 0;
  return cleaned
      .map((line) {
        if (line.trim().isEmpty) return '';
        final start = cut < line.length ? cut : line.length;
        return line.substring(start);
      })
      .join('\n');
}

String _substitutePathParam(String url, String key, String value) {
  if (key.isEmpty || value.isEmpty || url.isEmpty) return url;
  var result = url;
  final escaped = RegExp.escape(key);
  final colonPattern = RegExp('(^|[/?#]):$escaped(?=[/?#]|\$)');
  result = result.replaceAllMapped(
    colonPattern,
    (match) => '${match.group(1)}$value',
  );
  result = result.replaceAll('{$key}', value);
  return result;
}

void _ensureHeader(List<ApiKeyValue> headers, String name, String value) {
  if (headers.any(
    (header) => header.key.trim().toLowerCase() == name.toLowerCase(),
  )) {
    return;
  }
  headers.add(ApiKeyValue(key: name, value: value));
}

String _fallbackRequestName(String url) {
  final withoutQuery = url.split('?').first.split('#').first.trim();
  if (withoutQuery.isEmpty) return 'Bruno request';
  var path = withoutQuery;
  final scheme = withoutQuery.indexOf('://');
  if (scheme >= 0) {
    final afterScheme = withoutQuery.substring(scheme + 3);
    final slash = afterScheme.indexOf('/');
    path = slash >= 0 ? afterScheme.substring(slash + 1) : '';
  } else if (path.startsWith('/')) {
    path = path.substring(1);
  }
  final segments = path.split('/').where((part) => part.isNotEmpty).toList();
  if (segments.isNotEmpty) return segments.last;
  return 'Bruno request';
}

Map<String, dynamic> _mapValue(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) {
    return {for (final entry in value.entries) '${entry.key}': entry.value};
  }
  return const <String, dynamic>{};
}

List<dynamic> _listValue(Object? value) => value is List ? value : const [];

String _stringValue(Object? value, [String fallback = '']) {
  if (value == null) return fallback;
  if (value is String) return value;
  if (value is num || value is bool) return '$value';
  return fallback;
}

String _firstStringValue(Map<String, dynamic> map, List<String> keys) {
  for (final key in keys) {
    final value = map[key];
    if (value != null && value is! Map && value is! List) {
      final text = _stringValue(value);
      if (text.isNotEmpty) return text;
    }
  }
  return '';
}

bool _flag(Object? value, {bool fallback = false}) =>
    _optionalBool(value) ?? fallback;

bool? _optionalBool(Object? value) {
  if (value is bool) return value;
  if (value is num) return value != 0;
  if (value is String) {
    switch (value.trim().toLowerCase()) {
      case 'true':
      case 'yes':
      case '1':
        return true;
      case 'false':
      case 'no':
      case '0':
        return false;
    }
  }
  return null;
}

int? _optionalInt(Object? value) {
  if (value is num) return value.toInt();
  if (value is String) return int.tryParse(value.trim());
  return null;
}
