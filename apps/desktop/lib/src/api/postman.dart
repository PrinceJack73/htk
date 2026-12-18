/// Postman Collection v2.1 import/export.
///
/// Import is deliberately forgiving: every item is parsed independently, and
/// anything unsupported becomes a warning on [PostmanImportResult] instead of
/// failing the collection. Export writes a standard v2.1 document; HTK-only
/// details (base64 bodies, disabled rows) are represented with Postman's
/// nearest equivalent and documented in the exporter.
library;

// Regex fragments are raw strings concatenated to keep every backslash
// readable; interpolation would require escaping each one.
// ignore_for_file: prefer_interpolation_to_compose_strings

import 'dart:convert';

import 'api_models.dart';
import 'assertions.dart';

const String postmanCollectionSchema =
    'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

class PostmanImportResult {
  PostmanImportResult({required this.collection, List<String>? warnings})
    : warnings = warnings ?? [];

  final ApiCollection collection;
  final List<String> warnings;
}

/// Parse a v2.1 collection document. Throws [FormatException] only when the
/// top-level JSON is not a collection-shaped object.
PostmanImportResult importPostmanCollection(
  String document, {
  String fallbackName = 'Imported collection',
}) {
  final warnings = <String>[];
  Object? decoded;
  try {
    decoded = jsonDecode(document);
  } catch (error) {
    throw FormatException('Postman document is not valid JSON: $error');
  }
  if (decoded is! Map) {
    throw const FormatException('Postman document must be a JSON object.');
  }
  final root = Map<String, dynamic>.from(decoded);
  if (root['info'] is! Map &&
      root['item'] is! List &&
      root['request'] == null) {
    throw const FormatException(
      'Document is not a Postman v2.1 collection (missing info/item).',
    );
  }

  final info = _map(root['info']);
  final collectionAuth = root['auth'] == null
      ? ApiAuth(type: ApiAuthType.session)
      : ApiAuth.fromJson(root['auth'], warnings: warnings);
  final collection = ApiCollection(
    name: _string(info['name']).trim().isEmpty
        ? fallbackName
        : _string(info['name']).trim(),
    variables: [
      for (final variable in _list(root['variable']))
        if (_map(variable).isNotEmpty)
          ApiKeyValue.fromJson(variable, warnings: warnings, nameKey: 'key'),
    ],
    auth: collectionAuth,
    items: _parseItems(root['item'], collectionAuth, warnings),
  );
  return PostmanImportResult(collection: collection, warnings: warnings);
}

List<ApiItem> _parseItems(
  Object? raw,
  ApiAuth collectionAuth,
  List<String> warnings,
) {
  final items = <ApiItem>[];
  for (final entry in _list(raw)) {
    try {
      final map = _map(entry);
      if (map.isEmpty) {
        warnings.add('Skipped an empty Postman item.');
        continue;
      }
      final name = _string(map['name'], 'Untitled').trim();
      if (map['item'] is List) {
        items.add(
          ApiFolder(
            name: name.isEmpty ? 'Untitled folder' : name,
            items: _parseItems(map['item'], collectionAuth, warnings),
          ),
        );
        continue;
      }
      final request = map['request'] ?? map;
      final parsed = _parseRequest(
        name: name,
        rawRequest: request,
        collectionAuth: collectionAuth,
        warnings: warnings,
      );
      if (parsed != null) {
        parsed.tests.addAll(_parseTests(name, map['event'], warnings));
        parsed.comments.addAll(_parseComments(map, warnings));
        items.add(parsed);
      }
    } catch (error) {
      warnings.add('Skipped an unreadable Postman item: $error');
    }
  }
  return items;
}

/// HTK writes team comments both as a human-readable item description and as
/// an `_htk_comments` extension so a re-import keeps ids/authors/timestamps.
List<ApiComment> _parseComments(
  Map<String, dynamic> item,
  List<String>? warnings,
) {
  final raw = item['_htk_comments'] ?? _map(item['request'])['_htk_comments'];
  final comments = <ApiComment>[];
  for (final entry in _list(raw)) {
    final map = _map(entry);
    if (map.isEmpty || _string(map['text']).trim().isEmpty) {
      warnings?.add('Skipped an empty request comment.');
      continue;
    }
    comments.add(ApiComment.fromJson(map, warnings: warnings));
  }
  return comments;
}

ApiRequest? _parseRequest({
  required String name,
  required Object? rawRequest,
  required ApiAuth collectionAuth,
  required List<String> warnings,
}) {
  final map = rawRequest is Map
      ? _map(rawRequest)
      : <String, dynamic>{'url': rawRequest, 'method': 'GET'};

  final (url, params) = _parseUrl(map['url'], warnings);
  final method = _string(map['method'], 'GET').toUpperCase();
  final headers = <ApiKeyValue>[];
  for (final header in _list(map['header'])) {
    final parsed = ApiKeyValue.fromPostman(header, warnings: warnings);
    if (parsed.key.isNotEmpty) headers.add(parsed);
  }

  final body = _parseBody(map['body'], headers, warnings);
  final auth = map['auth'] == null
      ? collectionAuth.copy()
      : ApiAuth.fromJson(map['auth'], warnings: warnings);

  final settings = ApiSettings();
  final behavior = _map(map['protocolProfileBehavior']);
  if (behavior['followRedirects'] is bool) {
    settings.followRedirects = behavior['followRedirects'] as bool;
  }
  if (behavior['maxRedirects'] is num) {
    settings.maxRedirects = (behavior['maxRedirects'] as num).toInt().clamp(
      0,
      50,
    );
  }
  if (map['timeout'] is num) {
    settings.timeoutMs = (map['timeout'] as num).toInt().clamp(1, 600000);
  }

  final request = ApiRequest(
    name: name.isEmpty ? _fallbackName(url) : name,
    spec: ApiRequestSpec(
      method: method,
      url: url,
      headers: headers,
      body: body,
      settings: settings,
    ),
    params: params,
    auth: auth,
  );
  return request;
}

(String, List<ApiKeyValue>) _parseUrl(Object? raw, List<String> warnings) {
  if (raw == null) return ('', []);
  if (raw is String) return splitUrlQuery(raw);
  final map = _map(raw);
  final params = <ApiKeyValue>[];
  for (final query in _list(map['query'])) {
    final row = _map(query);
    if (row.isEmpty) continue;
    final key = _string(row['key']);
    if (key.isEmpty) continue;
    params.add(
      ApiKeyValue(
        key: key,
        value: _string(row['value']),
        enabled: !_bool(row['disabled'], false),
      ),
    );
  }

  final rawText = _string(map['raw']);
  if (rawText.isNotEmpty) {
    final (base, inline) = splitUrlQuery(rawText);
    if (params.isEmpty) return (base, inline);
    // `raw` and `query` should agree; the structured rows win, but keep the
    // base URL from `raw`.
    return (base, params);
  }

  final protocol = _string(map['protocol'], 'https').isEmpty
      ? 'https'
      : _string(map['protocol'], 'https');
  final host = _host(map['host']);
  final path = _path(map['path']);
  final base = host.isEmpty
      ? path
      : '$protocol://$host${path.isEmpty ? '' : '/$path'}';
  if (base.isEmpty) {
    warnings.add('A Postman request has no URL.');
  }
  return (base, params);
}

String _host(Object? raw) {
  if (raw is String) return raw;
  if (raw is List) return raw.whereType<Object?>().map((e) => '$e').join('.');
  return '';
}

String _path(Object? raw) {
  if (raw is String) return raw.replaceFirst(RegExp(r'^/+'), '');
  if (raw is List) {
    return raw
        .whereType<Object?>()
        .map((part) => '$part'.replaceFirst(RegExp(r'^/+'), ''))
        .where((part) => part.isNotEmpty)
        .join('/');
  }
  return '';
}

ApiBody _parseBody(
  Object? raw,
  List<ApiKeyValue> headers,
  List<String> warnings,
) {
  if (raw == null) return ApiBody();
  final map = _map(raw);
  final mode = _string(map['mode']).toLowerCase();
  switch (mode) {
    case '':
    case 'none':
      return ApiBody();
    case 'raw':
      final text = _string(map['raw']);
      final language = _string(
        _map(map['options'])['raw'] is Map
            ? _map(_map(map['options'])['raw'])['language']
            : '',
      );
      final isJson =
          language.toLowerCase() == 'json' ||
          _headerValue(headers, 'content-type').toLowerCase().contains('json');
      if (isJson && !_hasHeader(headers, 'content-type')) {
        headers.add(
          ApiKeyValue(key: 'Content-Type', value: 'application/json'),
        );
      }
      return ApiBody(
        mode: isJson ? ApiBodyMode.json : ApiBodyMode.raw,
        text: text,
      );
    case 'urlencoded':
      final fields = [
        for (final field in _list(map['urlencoded']))
          if (_map(field).isNotEmpty) _map(field),
      ];
      final text = fields
          .where((field) => !_bool(field['disabled'], false))
          .map(
            (field) =>
                '${Uri.encodeQueryComponent(_string(field['key']))}='
                '${Uri.encodeQueryComponent(_string(field['value']))}',
          )
          .join('&');
      if (!_hasHeader(headers, 'content-type')) {
        headers.add(
          ApiKeyValue(
            key: 'Content-Type',
            value: 'application/x-www-form-urlencoded',
          ),
        );
      }
      return ApiBody(mode: ApiBodyMode.raw, text: text);
    case 'formdata':
      final fields = [
        for (final field in _list(map['formdata']))
          if (_map(field).isNotEmpty) _map(field),
      ];
      final multipart = <ApiMultipartField>[];
      for (final field in fields) {
        final key = _string(field['key']);
        if (key.isEmpty) continue;
        final type = _string(field['type'], 'text');
        if (type == 'file') {
          final src = field['src'];
          final path = src is List
              ? (src.isEmpty ? '' : _string(src.first))
              : _string(src);
          multipart.add(
            ApiMultipartField(
              name: key,
              path: path,
              filename: _string(field['filename']),
              contentType: _string(field['contentType']),
              isFile: true,
              enabled: !_bool(field['disabled'], false),
            ),
          );
        } else {
          multipart.add(
            ApiMultipartField(
              name: key,
              value: _string(field['value']),
              contentType: _string(field['contentType']),
              enabled: !_bool(field['disabled'], false),
            ),
          );
        }
      }
      return ApiBody(mode: ApiBodyMode.multipart, multipart: multipart);
    case 'graphql':
      final graphql = _map(map['graphql']);
      final query = _string(graphql['query']);
      final variables = graphql['variables'];
      final variablesText = variables is String
          ? variables
          : (variables == null
                ? ''
                : const JsonEncoder.withIndent('  ').convert(variables));
      if (!_hasHeader(headers, 'content-type')) {
        headers.add(
          ApiKeyValue(key: 'Content-Type', value: 'application/json'),
        );
      }
      return ApiBody(
        mode: ApiBodyMode.graphql,
        text: query,
        graphqlVariables: variablesText,
      );
    case 'file':
      warnings.add(
        'Skipped a binary file body: Postman stores only a local path and the '
        'file is not read during import.',
      );
      return ApiBody();
    default:
      warnings.add('Unsupported Postman body mode "$mode"; kept as raw text.');
      return ApiBody(mode: ApiBodyMode.raw, text: _string(map['raw']));
  }
}

bool _hasHeader(List<ApiKeyValue> headers, String name) =>
    headers.any((header) => header.key.toLowerCase() == name.toLowerCase());

String _headerValue(List<ApiKeyValue> headers, String name) {
  for (final header in headers) {
    if (header.key.toLowerCase() == name.toLowerCase()) return header.value;
  }
  return '';
}

String _fallbackName(String url) {
  final uri = Uri.tryParse(url);
  final path = uri?.path ?? '';
  final segments = path.split('/').where((part) => part.isNotEmpty);
  if (segments.isNotEmpty) return segments.last;
  if (uri?.host.isNotEmpty == true) return uri!.host;
  return url.isEmpty ? 'New request' : url;
}

// ---------------------------------------------------------------------------
// Postman test-script mapping
// ---------------------------------------------------------------------------

// Only whole JS literals are accepted; expressions, variables and function
// calls are never evaluated.
const String _jsString =
    r'''(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\$]|\\.)*`)''';
const String _jsNumber = r'-?\d+(?:\.\d+)?';
const String _jsLiteralPattern = '(?:$_jsString|$_jsNumber|true|false|null)';
final RegExp _statusCall = RegExp(
  r'pm\.response\.to\.have\.status\(\s*(\d{3})\s*\)',
);
final RegExp _statusEql = RegExp(
  r'pm\.expect\(\s*pm\.response\.code\s*\)\.to\.(?:be\.)?(?:eql|equal)\(\s*(\d{3})\s*\)',
);
final RegExp _statusClass = RegExp(
  r'pm\.response\.to\.be\.(success|redirection|clientError|serverError|info|ok)\b',
);
final RegExp _statusWithin = RegExp(
  r'pm\.expect\(\s*pm\.response\.code\s*\)\.to\.be\.within\(\s*(\d{3})\s*,\s*(\d{3})\s*\)',
);
final RegExp _durationBelow = RegExp(
  r'pm\.expect\(\s*pm\.response\.responseTime\s*\)\.to\.be\.'
          r'(below|lessThan|at\.most|within)\(\s*(' +
      _jsNumber +
      r')'
          r'(?:\s*,\s*(' +
      _jsNumber +
      r'))?\s*\)',
);
final RegExp _headerEql = RegExp(
  r'pm\.expect\(\s*pm\.response\.headers\.get\(\s*(' +
      _jsString +
      r')\s*\)\s*\)'
          r'\.to\.(?:be\.)?(eql|equal|contain|include)\(\s*(' +
      _jsLiteralPattern +
      r')\s*\)',
);
final RegExp _headerExists = RegExp(
  r'pm\.response\.to\.have\.header\(\s*(' + _jsString + r')\s*\)',
);
final RegExp _jsonPathEql = RegExp(
  r'pm\.expect\(\s*pm\.response\.json\(\)'
          r'((?:\.[A-Za-z_$][A-Za-z0-9_$]*|\[\s*(?:\d+|' +
      _jsString +
      r')\s*\])+)'
          r'\s*\)\.to\.(?:be\.)?(eql|equal|contain|include)\(\s*(' +
      _jsLiteralPattern +
      r')\s*\)',
);
final RegExp _textEql = RegExp(
  r'pm\.expect\(\s*pm\.response\.text\(\)\s*\)'
          r'\.to\.(?:be\.)?(?:include|contain)\(\s*(' +
      _jsString +
      r')\s*\)',
);
final RegExp _scriptWrapper = RegExp(
  r'^(?:pm\.test\(|pm\.sendRequest\(|\}\)|\)\;|\};|if\s*\(|for\s*\(|while\s*\(|[{}]\s*;?\s*$)',
);
final RegExp _pathSegment = RegExp(
  r'^\[\s*(?:(\d+)|(' + _jsString + r'))\s*\]$',
);

/// Map Postman `event` test scripts to declarative assertions.
///
/// Recognised statements become [ApiAssertion]s; the rest are counted and
/// reported with one warning, never executed and never echoed (script text may
/// contain credentials).
List<ApiAssertion> _parseTests(
  String name,
  Object? rawEvents,
  List<String> warnings,
) {
  final assertions = <ApiAssertion>[];
  var unsupported = 0;
  final events = rawEvents is List
      ? rawEvents
      : (rawEvents is Map ? [rawEvents] : const []);
  for (final event in events) {
    final map = _map(event);
    if (_string(map['listen']).trim().toLowerCase() != 'test') continue;
    final script = _map(map['script']);
    if (_string(script['src']).trim().isNotEmpty) {
      unsupported++;
      continue;
    }
    final rawExec = script['exec'];
    final exec = rawExec is String ? [rawExec] : _list(rawExec);
    for (final source in exec) {
      for (final rawLine in _string(source).split('\n')) {
        final line = rawLine.trim();
        if (line.isEmpty || line.startsWith('//')) continue;
        final mapped = _mapTestLine(line);
        if (mapped != null) {
          assertions.add(mapped);
        } else if (!_scriptWrapper.hasMatch(line)) {
          unsupported++;
        }
      }
    }
  }
  if (unsupported > 0) {
    warnings.add(
      'Postman tests on "$name": $unsupported statement(s) are not supported '
      'and were skipped. Only status, response-time, header, JSON-path and '
      'body-contains checks are imported; recreate the rest with the Tests '
      'tab.',
    );
  }
  return assertions;
}

ApiAssertion? _mapTestLine(String line) {
  final status = _statusCall.firstMatch(line);
  if (status != null) {
    return buildStatusAssertion(int.parse(status.group(1)!));
  }
  final statusEql = _statusEql.firstMatch(line);
  if (statusEql != null) {
    return buildStatusAssertion(int.parse(statusEql.group(1)!));
  }
  final statusClass = _statusClass.firstMatch(line);
  if (statusClass != null) {
    final range = switch (statusClass.group(1)) {
      'info' => '1xx',
      'success' => '2xx',
      'redirection' => '3xx',
      'clientError' => '4xx',
      'serverError' => '5xx',
      _ => '200',
    };
    return range == '200'
        ? buildStatusAssertion(200)
        : buildStatusRangeAssertion(range);
  }
  final statusWithin = _statusWithin.firstMatch(line);
  if (statusWithin != null) {
    return buildStatusRangeAssertion(
      '${statusWithin.group(1)}-${statusWithin.group(2)}',
    );
  }
  final duration = _durationBelow.firstMatch(line);
  if (duration != null) {
    final operator = duration.group(1)!;
    final first = num.parse(duration.group(2)!);
    final second = duration.group(3);
    final limit = second == null
        ? first
        : (first == 0 ? num.parse(second) : first);
    final assertion = buildResponseTimeAssertion(limit.ceil());
    return operator == 'below' || operator == 'lessThan'
        ? assertion.copy(operator: ApiAssertionOperator.lessThan)
        : assertion;
  }
  final headerExists = _headerExists.firstMatch(line);
  if (headerExists != null) {
    final header = _jsLiteral(headerExists.group(1)!) as String;
    return ApiAssertion(
      type: ApiAssertionType.header,
      target: header,
      operator: ApiAssertionOperator.exists,
      expected: '',
    );
  }
  final header = _headerEql.firstMatch(line);
  if (header != null) {
    final headerName = _jsLiteral(header.group(1)!) as String;
    final value = _jsLiteral(header.group(3)!);
    final operator = header.group(2)!;
    return ApiAssertion(
      type: ApiAssertionType.header,
      target: headerName,
      operator: operator == 'contain' || operator == 'include'
          ? ApiAssertionOperator.contains
          : ApiAssertionOperator.equals,
      expected: value is String ? value : _encodeJsonValue(value),
    );
  }
  final text = _textEql.firstMatch(line);
  if (text != null) {
    return ApiAssertion(
      type: ApiAssertionType.body,
      operator: ApiAssertionOperator.contains,
      expected: _jsLiteral(text.group(1)!) as String,
    );
  }
  final json = _jsonPathEql.firstMatch(line);
  if (json != null) {
    final path = _normalizeJsonPath(json.group(1)!);
    final value = _jsLiteral(json.group(3)!);
    final operator = json.group(2)!;
    return ApiAssertion(
      type: ApiAssertionType.body,
      target: path,
      operator: operator == 'contain' || operator == 'include'
          ? ApiAssertionOperator.jsonPathContains
          : ApiAssertionOperator.jsonPathEquals,
      expected: _encodeJsonValue(value),
    );
  }
  return null;
}

String _encodeJsonValue(Object? value) {
  try {
    return jsonEncode(value);
  } catch (_) {
    return '$value';
  }
}

String _normalizeJsonPath(String raw) {
  var path = raw.startsWith('.') ? raw.substring(1) : raw;
  final buffer = StringBuffer();
  var index = 0;
  while (index < path.length) {
    if (path[index] != '[') {
      buffer.write(path[index]);
      index++;
      continue;
    }
    final close = path.indexOf(']', index);
    if (close < 0) return path;
    final segment = _pathSegment.firstMatch(path.substring(index, close + 1));
    if (segment == null) return path;
    final number = segment.group(1);
    if (number != null) {
      buffer.write('[$number]');
    } else {
      final decoded = _jsLiteral(segment.group(2)!) as String;
      buffer.write('[${jsonEncode(decoded)}]');
    }
    index = close + 1;
  }
  return buffer.isEmpty ? path : buffer.toString();
}

/// Decode one whole JS literal. Throws [FormatException] for anything that is
/// not a self-contained literal (expressions, identifiers, interpolation).
Object? _jsLiteral(String raw) {
  final text = raw.trim();
  switch (text) {
    case 'true':
      return true;
    case 'false':
      return false;
    case 'null':
      return null;
  }
  if (RegExp('^$_jsNumber\$').hasMatch(text)) return num.parse(text);
  if (text.length < 2) {
    throw FormatException('Not a JS literal: $text');
  }
  final quote = text[0];
  if (!const ['"', "'", '`'].contains(quote) || !text.endsWith(quote)) {
    throw FormatException('Not a JS literal: $text');
  }
  final body = text.substring(1, text.length - 1);
  if (quote == '`' && body.contains(r'${')) {
    throw const FormatException('Template interpolation is not supported.');
  }
  final out = StringBuffer();
  var index = 0;
  while (index < body.length) {
    final char = body[index++];
    if (char != r'\') {
      out.write(char);
      continue;
    }
    if (index >= body.length) {
      throw const FormatException('Unterminated JS escape.');
    }
    final escape = body[index++];
    switch (escape) {
      case 'n':
        out.write('\n');
      case 'r':
        out.write('\r');
      case 't':
        out.write('\t');
      case 'b':
        out.write('\b');
      case 'f':
        out.write('\f');
      case 'v':
        out.write('\v');
      case '0':
        out.write('\u0000');
      case 'u':
        if (index + 4 > body.length) {
          throw const FormatException('Incomplete unicode escape.');
        }
        final code = int.tryParse(body.substring(index, index + 4), radix: 16);
        if (code == null) {
          throw const FormatException('Invalid unicode escape.');
        }
        out.writeCharCode(code);
        index += 4;
      case 'x':
        if (index + 2 > body.length) {
          throw const FormatException('Incomplete hex escape.');
        }
        final code = int.tryParse(body.substring(index, index + 2), radix: 16);
        if (code == null) {
          throw const FormatException('Invalid hex escape.');
        }
        out.writeCharCode(code);
        index += 2;
      default:
        out.write(escape);
    }
  }
  return out.toString();
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

Map<String, dynamic> exportPostmanCollection(
  ApiCollection collection, {
  List<String>? warnings,
}) {
  if (collection.requests.any((request) => request.extract.isNotEmpty)) {
    warnings?.add(
      'Postman export omits Extract rules; response variables will not '
      'round-trip through Postman.',
    );
  }
  if (collection.requests.any((request) => request.tests.isNotEmpty)) {
    warnings?.add(
      'Postman export omits declarative tests; they will not round-trip '
      'through Postman.',
    );
  }
  return {
    'info': {
      'name': collection.name,
      'schema': postmanCollectionSchema,
      '_postman_id': collection.id,
    },
    if (collection.variables.isNotEmpty)
      'variable': [
        for (final variable in collection.variables)
          {
            'key': variable.key,
            'value': variable.value,
            if (!variable.enabled) 'disabled': true,
          },
      ],
    if (collection.auth.type != ApiAuthType.none &&
        collection.auth.type != ApiAuthType.inherit &&
        collection.auth.type != ApiAuthType.session)
      'auth': _exportAuth(collection.auth),
    'item': [for (final item in collection.items) _exportItem(item)],
  };
}

String encodePostmanCollection(
  ApiCollection collection, {
  List<String>? warnings,
}) =>
    const JsonEncoder.withIndent('  ')
        .convert(exportPostmanCollection(collection, warnings: warnings));

Map<String, dynamic> _exportItem(ApiItem item) => switch (item) {
  ApiFolder() => {
    'name': item.name,
    'item': [for (final child in item.items) _exportItem(child)],
  },
  ApiRequest() => {
    'name': item.name,
    'request': _exportRequest(item),
    if (item.comments.isNotEmpty) ...{
      'description': _commentsDescription(item.comments),
      '_htk_comments': [for (final comment in item.comments) comment.toJson()],
    },
  },
  _ => {'name': item.name},
};

String _commentsDescription(List<ApiComment> comments) {
  final out = StringBuffer('Team comments');
  for (final comment in comments) {
    final author = comment.author.trim().isEmpty
        ? 'Unknown'
        : comment.author.trim();
    out
      ..writeln()
      ..writeln()
      ..writeln('$author · ${comment.createdAt.toUtc().toIso8601String()}')
      ..writeln(comment.text);
  }
  return out.toString();
}

Map<String, dynamic> _exportRequest(ApiRequest request) {
  final mergedUrl = mergeUrlParams(request.spec.url, request.params);
  final uri = Uri.tryParse(mergedUrl);
  final query = [
    for (final param in request.params)
      {
        'key': param.key,
        'value': param.value,
        if (!param.enabled) 'disabled': true,
      },
  ];
  final url = <String, dynamic>{
    'raw': mergedUrl,
    if (uri != null && uri.hasScheme) 'protocol': uri.scheme,
    if (uri != null && uri.host.isNotEmpty) 'host': uri.host.split('.'),
    if (uri != null && uri.path.isNotEmpty)
      'path': uri.path.split('/').where((part) => part.isNotEmpty).toList(),
    if (query.isNotEmpty) 'query': query,
  };

  final body = _exportBody(request);
  final result = <String, dynamic>{
    'method': request.spec.method.toUpperCase(),
    'header': [
      for (final header in request.spec.headers)
        {
          'key': header.key,
          'value': header.value,
          if (!header.enabled) 'disabled': true,
        },
    ],
    'url': url,
  };
  if (body != null) result['body'] = body;
  if (request.auth.type != ApiAuthType.none &&
      request.auth.type != ApiAuthType.inherit &&
      request.auth.type != ApiAuthType.session) {
    result['auth'] = _exportAuth(request.auth);
  }
  return result;
}

Map<String, dynamic>? _exportBody(ApiRequest request) {
  final body = request.spec.body;
  if (body.mode == ApiBodyMode.none || body.isEmpty) return null;
  switch (body.mode) {
    case ApiBodyMode.json:
      return {
        'mode': 'raw',
        'raw': body.text,
        'options': {
          'raw': {'language': 'json'},
        },
      };
    case ApiBodyMode.base64:
      return {
        'mode': 'raw',
        'raw': body.base64,
        'options': {
          'raw': {'language': 'text'},
        },
      };
    case ApiBodyMode.multipart:
      return {
        'mode': 'formdata',
        'formdata': [
          for (final field in body.multipart)
            if (field.name.isNotEmpty)
              if (field.isFile)
                {
                  'key': field.name,
                  'type': 'file',
                  'src': field.path,
                  if (field.filename.isNotEmpty) 'filename': field.filename,
                  if (field.contentType.isNotEmpty)
                    'contentType': field.contentType,
                  if (!field.enabled) 'disabled': true,
                }
              else
                {
                  'key': field.name,
                  'value': field.value,
                  'type': 'text',
                  if (field.contentType.isNotEmpty)
                    'contentType': field.contentType,
                  if (!field.enabled) 'disabled': true,
                },
        ],
      };
    case ApiBodyMode.graphql:
      Object? variables;
      try {
        variables = jsonDecode(body.graphqlVariables);
      } catch (_) {
        variables = const <String, dynamic>{};
      }
      return {
        'mode': 'graphql',
        'graphql': {'query': body.text, 'variables': variables},
      };
    case ApiBodyMode.raw:
      final contentType = _headerValue(
        request.spec.headers,
        'content-type',
      ).toLowerCase();
      if (contentType.contains('application/x-www-form-urlencoded')) {
        return {
          'mode': 'urlencoded',
          'urlencoded': [
            for (final pair in body.text.split('&'))
              if (pair.isNotEmpty)
                {
                  'key': Uri.decodeQueryComponent(pair.split('=').first),
                  'value': pair.contains('=')
                      ? Uri.decodeQueryComponent(
                          pair.substring(pair.indexOf('=') + 1),
                        )
                      : '',
                },
          ],
        };
      }
      if (contentType.contains('multipart/form-data')) {
        final form = _parseMultipartText(body.text);
        if (form != null) {
          return {'mode': 'formdata', 'formdata': form};
        }
      }
      return {
        'mode': 'raw',
        'raw': body.text,
        'options': {
          'raw': {'language': 'text'},
        },
      };
    case ApiBodyMode.none:
      return null;
  }
}

List<Map<String, dynamic>>? _parseMultipartText(String text) {
  // The body carries no content-type; the first boundary line is the
  // delimiter used by the importer and by hand-written test fixtures.
  final firstLine = text.split('\r\n').first;
  if (!firstLine.startsWith('--')) return null;
  final boundary = firstLine.substring(2);
  final parts = <Map<String, dynamic>>[];
  for (final segment in text.split('--$boundary')) {
    final trimmed = segment.trim();
    if (trimmed.isEmpty || trimmed == '--') continue;
    final split = segment.indexOf('\r\n\r\n');
    if (split < 0) continue;
    final headers = segment.substring(0, split);
    final body = segment
        .substring(split + 4)
        .replaceFirst(RegExp(r'\r\n$'), '');
    final name = RegExp(r'name="([^"]*)"').firstMatch(headers)?.group(1);
    if (name == null || name.isEmpty) continue;
    final filename = RegExp(r'filename="([^"]*)"')
        .firstMatch(headers)
        ?.group(1);
    final part = <String, dynamic>{
      'key': name,
      'value': filename == null ? body : '',
    };
    if (filename != null) {
      part['type'] = 'file';
      part['src'] = filename;
    }
    parts.add(part);
  }
  return parts.isEmpty ? null : parts;
}

Map<String, dynamic> _exportAuth(ApiAuth auth) => switch (auth.type) {
  ApiAuthType.basic => {
    'type': 'basic',
    'basic': [
      {'key': 'username', 'value': auth.username, 'type': 'string'},
      {'key': 'password', 'value': auth.password, 'type': 'string'},
    ],
  },
  ApiAuthType.bearer => {
    'type': 'bearer',
    'bearer': [
      {'key': 'token', 'value': auth.token, 'type': 'string'},
    ],
  },
  ApiAuthType.apiKey => {
    'type': 'apikey',
    'apikey': [
      {'key': 'key', 'value': auth.apiKeyName, 'type': 'string'},
      {'key': 'value', 'value': auth.apiKeyValue, 'type': 'string'},
      {
        'key': 'in',
        'value': auth.apiKeyInHeader ? 'header' : 'query',
        'type': 'string',
      },
    ],
  },
  ApiAuthType.oauth2 => {
    'type': 'oauth2',
    'oauth2': [
      {'key': 'accessTokenUrl', 'value': auth.oauthTokenUrl, 'type': 'string'},
      {'key': 'clientId', 'value': auth.oauthClientId, 'type': 'string'},
      {
        'key': 'clientSecret',
        'value': auth.oauthClientSecret,
        'type': 'string',
      },
      {'key': 'scope', 'value': auth.oauthScope, 'type': 'string'},
      {
        'key': 'grant_type',
        'value': switch (auth.oauthGrant) {
          ApiOAuth2Grant.password => 'password',
          ApiOAuth2Grant.refreshToken => 'refresh_token',
          ApiOAuth2Grant.clientCredentials => 'client_credentials',
        },
        'type': 'string',
      },
      if (auth.oauthGrant == ApiOAuth2Grant.password) ...{
        {'key': 'username', 'value': auth.username, 'type': 'string'},
        {'key': 'password', 'value': auth.password, 'type': 'string'},
      },
      if (auth.oauthGrant == ApiOAuth2Grant.refreshToken)
        {
          'key': 'refreshToken',
          'value': auth.oauthRefreshToken,
          'type': 'string',
        },
    ],
  },
  ApiAuthType.digest => {
    'type': 'digest',
    'digest': [
      {'key': 'username', 'value': auth.username, 'type': 'string'},
      {'key': 'password', 'value': auth.password, 'type': 'string'},
    ],
  },
  ApiAuthType.inherit => {'type': 'noauth'},
  ApiAuthType.session => {'type': 'noauth'},
  ApiAuthType.none => {'type': 'noauth'},
};

// Local copies of the small tolerant readers. Keeping the importer dependency
// free of widget code makes it usable from CLI/tests as well.
Map<String, dynamic> _map(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) return Map<String, dynamic>.from(value);
  return const {};
}

List<dynamic> _list(Object? value) => value is List ? value : const [];

String _string(Object? value, [String fallback = '']) =>
    value is String ? value : (value == null ? fallback : '$value');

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
