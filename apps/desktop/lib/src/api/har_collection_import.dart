/// HAR 1.2 request import.
///
/// The importer maps `log.entries[*].request` into normal API requests. It is
/// deliberately forgiving: malformed entries are skipped with a warning, while
/// only a document that cannot yield any usable request throws
/// [FormatException]. Response bodies and timings are ignored.
library;

import 'dart:convert';

import 'api_models.dart';

/// Collection name used when the caller does not supply one.
const String defaultHarCollectionName = 'Imported HAR requests';

/// Maximum number of HAR entries inspected by an import.
const int maxHarImportEntries = 1000;

/// Maximum request body size (UTF-8 bytes) kept by an import.
const int maxHarImportBodyBytes = 2 * 1024 * 1024;

class HarImportResult {
  HarImportResult({required this.collection, List<String>? warnings})
    : warnings = warnings ?? [];

  final ApiCollection collection;
  final List<String> warnings;

  int get requestCount => collection.requests.length;
}

/// True when [source] is a JSON HAR document with a `log.entries` list.
///
/// Malformed or non-HAR input returns false and never throws.
bool looksLikeHarDocument(String source) {
  try {
    final decoded = jsonDecode(source);
    if (decoded is! Map) return false;
    final log = decoded['log'];
    if (log is! Map) return false;
    return log['entries'] is List;
  } catch (_) {
    return false;
  }
}

/// Parse a HAR 1.2 document into a single collection of requests.
HarImportResult importHarCollection(
  String document, {
  String fallbackName = defaultHarCollectionName,
}) {
  final warnings = <String>[];
  Object? decoded;
  try {
    decoded = jsonDecode(document);
  } catch (error) {
    throw FormatException('HAR document is not valid JSON: $error');
  }
  if (decoded is! Map) {
    throw const FormatException('HAR document must be a JSON object.');
  }
  final root = Map<String, dynamic>.from(decoded);
  final rawLog = root['log'];
  if (rawLog is! Map) {
    throw const FormatException(
      'Document is not a HAR document (missing log object).',
    );
  }
  final log = Map<String, dynamic>.from(rawLog);
  final rawEntries = log['entries'];
  if (rawEntries is! List) {
    throw const FormatException(
      'Document is not a HAR document (missing log.entries list).',
    );
  }
  if (rawEntries.isEmpty) {
    throw const FormatException(
      'The HAR document contains no request entries.',
    );
  }

  var entries = rawEntries;
  if (rawEntries.length > maxHarImportEntries) {
    warnings.add(
      'The HAR document contains ${rawEntries.length} entries; only the '
      'first $maxHarImportEntries were imported.',
    );
    entries = rawEntries.sublist(0, maxHarImportEntries);
  }

  final requests = <ApiRequest>[];
  for (var index = 0; index < entries.length; index++) {
    final rawEntry = entries[index];
    if (rawEntry is! Map) {
      warnings.add('Skipped HAR entry ${index + 1}: it is not an object.');
      continue;
    }
    final entry = Map<String, dynamic>.from(rawEntry);
    final rawRequest = entry['request'];
    if (rawRequest is! Map) {
      warnings.add('Skipped HAR entry ${index + 1}: missing request object.');
      continue;
    }
    try {
      final parsed = _parseRequest(
        Map<String, dynamic>.from(rawRequest),
        entry,
        index + 1,
        warnings,
      );
      if (parsed != null) requests.add(parsed);
    } catch (error) {
      warnings.add(
        'Skipped HAR entry ${index + 1}: it could not be read ($error).',
      );
    }
  }

  if (requests.isEmpty) {
    throw const FormatException(
      'The HAR document contains no valid HTTP requests.',
    );
  }
  final name = fallbackName.trim().isEmpty
      ? defaultHarCollectionName
      : fallbackName.trim();
  return HarImportResult(
    collection: ApiCollection(name: name, items: requests),
    warnings: warnings,
  );
}

const Set<String> _skippedHeaders = {
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
};

ApiRequest? _parseRequest(
  Map<String, dynamic> request,
  Map<String, dynamic> entry,
  int position,
  List<String> warnings,
) {
  final method = _text(request['method']).trim().toUpperCase();
  final rawUrl = _text(request['url']).trim();
  if (method.isEmpty || rawUrl.isEmpty) {
    warnings.add('Skipped HAR entry $position: missing request method or URL.');
    return null;
  }
  if (Uri.tryParse(rawUrl) == null) {
    warnings.add('Skipped HAR entry $position: invalid request URL.');
    return null;
  }
  final (baseUrl, inlineQuery) = splitUrlQuery(rawUrl);
  if (baseUrl.trim().isEmpty) {
    warnings.add('Skipped HAR entry $position: request URL has no base.');
    return null;
  }

  final params = _parseQueryParams(request['queryString'], inlineQuery);

  final headers = <ApiKeyValue>[];
  for (final rawHeader in _list(request['headers'])) {
    if (rawHeader is! Map) continue;
    final header = Map<String, dynamic>.from(rawHeader);
    final name = _text(header['name']).trim();
    if (name.isEmpty || name.startsWith(':')) continue;
    if (_skippedHeaders.contains(name.toLowerCase())) continue;
    headers.add(ApiKeyValue(key: name, value: _text(header['value'])));
  }

  if (!_hasHeader(headers, 'cookie')) {
    final cookies = <String>[];
    for (final rawCookie in _list(request['cookies'])) {
      if (rawCookie is! Map) continue;
      final cookie = Map<String, dynamic>.from(rawCookie);
      final name = _text(cookie['name']).trim();
      if (name.isEmpty) continue;
      cookies.add('$name=${_text(cookie['value'])}');
    }
    if (cookies.isNotEmpty) {
      headers.add(ApiKeyValue(key: 'Cookie', value: cookies.join('; ')));
    }
  }

  final body = _parseBody(request['postData'], headers, warnings);
  final name = _requestName(entry, request, rawUrl, method, position);

  return ApiRequest(
    name: name,
    spec: ApiRequestSpec(
      method: method,
      url: baseUrl,
      headers: headers,
      body: body,
    ),
    params: params,
  );
}

List<ApiKeyValue> _parseQueryParams(
  Object? raw,
  List<ApiKeyValue> inlineQuery,
) {
  final structured = <ApiKeyValue>[];
  for (final rawParam in _list(raw)) {
    if (rawParam is! Map) continue;
    final param = Map<String, dynamic>.from(rawParam);
    final name = _text(param['name']).trim();
    if (name.isEmpty) continue;
    structured.add(ApiKeyValue(key: name, value: _text(param['value'])));
  }
  if (structured.isNotEmpty) return structured;
  return [
    for (final param in inlineQuery)
      if (param.key.trim().isNotEmpty)
        ApiKeyValue(key: param.key.trim(), value: param.value),
  ];
}

ApiBody _parseBody(
  Object? raw,
  List<ApiKeyValue> headers,
  List<String> warnings,
) {
  if (raw is! Map) return ApiBody();
  final postData = Map<String, dynamic>.from(raw);
  if (postData.isEmpty) return ApiBody();

  var text = _text(postData['text']);
  final rawParams = [
    for (final param in _list(postData['params']))
      if (param is Map) Map<String, dynamic>.from(param),
  ];
  final mime = _text(postData['mimeType']).trim();
  final headerMime = _headerValue(headers, 'content-type').trim();
  final effectiveMime = (mime.isNotEmpty ? mime : headerMime).toLowerCase();

  if (text.trim().isEmpty && rawParams.isEmpty) {
    if (_looksBinaryMime(effectiveMime)) {
      warnings.add(
        'A HAR request body of type "${mime.isEmpty ? headerMime : mime}" has '
        'no text content; binary request bodies cannot be represented in HAR '
        'text.',
      );
    }
    return ApiBody();
  }

  if (text.isNotEmpty) text = _capBodyText(text, warnings);

  if (effectiveMime.contains('x-www-form-urlencoded')) {
    final encoded = text.trim().isNotEmpty
        ? text
        : _encodeFormParams(rawParams);
    final bodyText = _capBodyText(encoded, warnings);
    if (bodyText.trim().isEmpty) return ApiBody();
    _ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    return ApiBody(mode: ApiBodyMode.raw, text: bodyText);
  }

  if (effectiveMime.contains('multipart/form-data')) {
    final fields = <ApiMultipartField>[];
    final missingAttachments = <String>[];
    for (final param in rawParams) {
      final name = _text(param['name']).trim();
      if (name.isEmpty) continue;
      final fileName = _text(param['fileName'] ?? param['filename']).trim();
      final contentType = _text(param['contentType'] ?? param['content_type'])
          .trim();
      final path = _text(param['path']).trim();
      final isFile = path.isNotEmpty;
      if (fileName.isNotEmpty && path.isEmpty) {
        missingAttachments.add(name);
      }
      fields.add(
        ApiMultipartField(
          name: name,
          value: _text(param['value']),
          path: path,
          filename: fileName,
          contentType: contentType,
          isFile: isFile,
        ),
      );
    }
    if (fields.isNotEmpty) {
      if (missingAttachments.isNotEmpty) {
        warnings.add(
          'Multipart file field(s) ${missingAttachments.join(', ')} were '
          'imported without file contents; HAR does not store attachments. '
          'Choose the file again before sending.',
        );
      }
      return ApiBody(mode: ApiBodyMode.multipart, multipart: fields);
    }
    if (text.trim().isNotEmpty) {
      warnings.add(
        'A multipart/form-data body had no structured fields; its text was '
        'imported as a raw body instead.',
      );
      return ApiBody(mode: ApiBodyMode.raw, text: text);
    }
    warnings.add(
      'A multipart/form-data body had no usable fields or text; it was skipped.',
    );
    return ApiBody();
  }

  final decodedJson = _decodeJson(text);
  if (effectiveMime.contains('json')) {
    if (text.trim().isEmpty) {
      if (rawParams.isNotEmpty) {
        warnings.add(
          'Skipped ${rawParams.length} postData param(s) for a JSON body with '
          'no text.',
        );
      }
      return ApiBody();
    }
    if (decodedJson.valid && decodedJson.value is Map) {
      final map = Map<String, dynamic>.from(decodedJson.value as Map);
      final query = map['query'];
      if (query is String) {
        var persistedQueryId = '';
        final extensions = map['extensions'];
        if (extensions is Map) {
          final persisted = extensions['persistedQuery'];
          if (persisted is Map) {
            final hash = persisted['sha256Hash'] ?? persisted['id'];
            if (hash is String) persistedQueryId = hash.trim();
          }
        }
        _ensureHeader(headers, 'Content-Type', 'application/json');
        return ApiBody(
          mode: ApiBodyMode.graphql,
          text: query,
          graphqlVariables: _graphqlVariablesText(map['variables']),
          operationName: _text(map['operationName']).trim(),
          persistedQueryId: persistedQueryId,
        );
      }
    }
    _ensureHeader(headers, 'Content-Type', 'application/json');
    return ApiBody(mode: ApiBodyMode.json, text: text);
  }

  if (decodedJson.valid &&
      (decodedJson.value is Map || decodedJson.value is List)) {
    _ensureHeader(headers, 'Content-Type', 'application/json');
    return ApiBody(mode: ApiBodyMode.json, text: text);
  }

  if (text.trim().isNotEmpty) {
    if (mime.isNotEmpty) _ensureHeader(headers, 'Content-Type', mime);
    return ApiBody(mode: ApiBodyMode.raw, text: text);
  }

  if (rawParams.isNotEmpty) {
    warnings.add(
      'Skipped ${rawParams.length} postData param(s) for an unsupported body '
      'type "${effectiveMime.isEmpty ? 'unknown' : effectiveMime}".',
    );
  } else if (_looksBinaryMime(effectiveMime)) {
    warnings.add(
      'A HAR request body of type "${mime.isEmpty ? headerMime : mime}" has no '
      'text content; binary request bodies cannot be represented in HAR text.',
    );
  }
  return ApiBody();
}

({bool valid, Object? value}) _decodeJson(String text) {
  final trimmed = text.trim();
  if (trimmed.isEmpty) return (valid: false, value: null);
  try {
    return (valid: true, value: jsonDecode(trimmed));
  } catch (_) {
    return (valid: false, value: null);
  }
}

String _graphqlVariablesText(Object? variables) {
  if (variables == null) return '';
  if (variables is String) return variables;
  return const JsonEncoder.withIndent('  ').convert(variables);
}

String _encodeFormParams(List<Map<String, dynamic>> params) {
  final fields = <String>[];
  for (final param in params) {
    final name = _text(param['name']).trim();
    if (name.isEmpty) continue;
    fields.add(
      '${Uri.encodeQueryComponent(name)}='
      '${Uri.encodeQueryComponent(_text(param['value']))}',
    );
  }
  return fields.join('&');
}

bool _looksBinaryMime(String mime) {
  if (mime.isEmpty) return false;
  if (mime.startsWith('text/')) return false;
  if (mime.contains('json') ||
      mime.contains('xml') ||
      mime.contains('javascript') ||
      mime.contains('ecmascript') ||
      mime.contains('yaml') ||
      mime.contains('x-www-form-urlencoded') ||
      mime.contains('multipart/form-data') ||
      mime.contains('graphql') ||
      mime.contains('csv') ||
      mime.contains('html')) {
    return false;
  }
  return true;
}

String _capBodyText(String text, List<String> warnings) {
  final bytes = utf8.encode(text);
  if (bytes.length <= maxHarImportBodyBytes) return text;
  var end = maxHarImportBodyBytes;
  while (end > 0 && (bytes[end] & 0xC0) == 0x80) {
    end--;
  }
  final truncated = utf8.decode(bytes.sublist(0, end));
  warnings.add(
    'Truncated a HAR request body to $maxHarImportBodyBytes bytes (2 MiB '
    'limit).',
  );
  return truncated;
}

String _requestName(
  Map<String, dynamic> entry,
  Map<String, dynamic> request,
  String rawUrl,
  String method,
  int position,
) {
  final comment = _text(entry['comment']).trim();
  if (comment.isNotEmpty) return comment;
  final requestComment = _text(request['comment']).trim();
  if (requestComment.isNotEmpty) return requestComment;
  final uri = Uri.tryParse(rawUrl);
  if (uri != null) {
    final segments = uri.path
        .split('/')
        .where((segment) => segment.isNotEmpty)
        .toList();
    if (segments.isNotEmpty) {
      final last = segments.last.trim();
      if (last.isNotEmpty) return last;
    }
    final hostPath = '${uri.host}${uri.path}'.trim();
    if (hostPath.isNotEmpty) return '$method $hostPath';
  }
  return 'Request $position';
}

bool _hasHeader(List<ApiKeyValue> headers, String name) => headers.any(
  (header) => header.enabled && header.key.toLowerCase() == name.toLowerCase(),
);

void _ensureHeader(List<ApiKeyValue> headers, String name, String value) {
  if (_hasHeader(headers, name)) return;
  headers.add(ApiKeyValue(key: name, value: value));
}

String _headerValue(List<ApiKeyValue> headers, String name) {
  for (final header in headers) {
    if (header.key.toLowerCase() == name.toLowerCase()) return header.value;
  }
  return '';
}

String _text(Object? value, [String fallback = '']) {
  if (value == null) return fallback;
  if (value is String) return value;
  if (value is num || value is bool) return '$value';
  return fallback;
}

List<dynamic> _list(Object? value) => value is List ? value : const [];
