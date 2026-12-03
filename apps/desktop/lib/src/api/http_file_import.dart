/// JetBrains/VS Code `.http` request-file import.
///
/// The parser is intentionally forgiving: comments and `###` separators are
/// skipped, unknown script/directive blocks are ignored, and a malformed block
/// becomes a warning instead of failing the whole file. Only document-level
/// problems (empty input or no requests at all) throw [FormatException].
library;

import 'api_models.dart';

/// Collection name used when the caller does not supply one.
const String defaultHttpFileCollectionName = 'Imported .http requests';

class HttpFileImportResult {
  HttpFileImportResult({required this.collection, List<String>? warnings})
    : warnings = warnings ?? [];

  final ApiCollection collection;
  final List<String> warnings;

  /// Requests at every depth of the imported tree.
  int get requestCount => collection.requests.length;
}

/// Parse a `.http` document into a collection of requests.
///
/// Supported syntax:
///
/// * `#` and `//` comments.
/// * `###` separators, with an optional request name after the hashes.
/// * `@name = value` variables, substituted into URLs, headers and bodies as
///   `{{name}}`.
/// * `METHOD URL` request lines (GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS).
/// * `Name: value` headers.
/// * A blank line followed by a text, form or multiline JSON body.
///
/// Response-handler blocks (`> {% … %}`) and unsupported `<` directives are
/// ignored safely; body-from-file directives are reported as warnings.
HttpFileImportResult parseHttpFile(
  String document, {
  String fallbackName = defaultHttpFileCollectionName,
}) {
  final normalized = document.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  if (normalized.trim().isEmpty) {
    throw const FormatException(
      'The .http file is empty. Paste a request file or enter a path to one.',
    );
  }

  final warnings = <String>[];
  final variables = <String, String>{};
  final requests = <ApiRequest>[];
  final segments = _splitSegments(normalized);

  for (final segment in segments) {
    final request = _parseSegment(segment, variables, warnings);
    if (request != null) requests.add(request);
  }

  if (requests.isEmpty) {
    throw const FormatException(
      'No requests were found. Add a request line such as '
      '"GET https://api.example.com/users".',
    );
  }

  final name = fallbackName.trim().isEmpty
      ? defaultHttpFileCollectionName
      : fallbackName.trim();
  return HttpFileImportResult(
    collection: ApiCollection(
      name: name,
      variables: [
        for (final entry in variables.entries)
          ApiKeyValue(key: entry.key, value: entry.value),
      ],
      items: requests,
    ),
    warnings: warnings,
  );
}

/// Alias for [parseHttpFile]; reads no files and has no side effects.
HttpFileImportResult importHttpFile(
  String document, {
  String fallbackName = defaultHttpFileCollectionName,
}) => parseHttpFile(document, fallbackName: fallbackName);

/// True when [source] looks like pasted `.http` text rather than a file path.
///
/// A single-line source containing a request method or a URL is treated as a
/// document; otherwise a one-line value is assumed to be a path.
bool looksLikeHttpFileDocument(String source) {
  final trimmed = source.trimLeft();
  if (trimmed.isEmpty) return false;
  if (trimmed.contains('\n')) return true;
  if (trimmed.startsWith('#') ||
      trimmed.startsWith('@') ||
      trimmed.startsWith('//')) {
    return true;
  }
  final firstToken = trimmed.split(RegExp(r'\s+')).first.toUpperCase();
  if (apiMethods.contains(firstToken)) return true;
  return trimmed.contains('://') || trimmed.startsWith('{{');
}

class _HttpSegment {
  const _HttpSegment({required this.name, required this.lines});

  /// Optional name written after the `###` separator.
  final String name;
  final List<String> lines;
}

final RegExp _separatorPattern = RegExp(r'^#{3,}\s*(.*)$');
final RegExp _variablePattern = RegExp(
  r'^@([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$',
);
final RegExp _requestLinePattern = RegExp(r'^([A-Za-z][A-Za-z0-9_-]*)\s+(.+)$');
final RegExp _headerPattern = RegExp(r'^([^:]+?)\s*:\s*(.*)$');
final RegExp _placeholderPattern = RegExp(r'\{\{\s*([^{}]+?)\s*\}\}');
final RegExp _httpVersionSuffix = RegExp(
  r'\s+HTTP/\d(?:\.\d)?\s*$',
  caseSensitive: false,
);

List<_HttpSegment> _splitSegments(String document) {
  final lines = document.split('\n');
  final segments = <_HttpSegment>[];
  var start = 0;
  var name = '';
  for (var index = 0; index < lines.length; index++) {
    final match = _separatorPattern.firstMatch(lines[index].trimLeft());
    if (match == null) continue;
    segments.add(_HttpSegment(name: name, lines: lines.sublist(start, index)));
    name = match.group(1)!.trim();
    start = index + 1;
  }
  segments.add(_HttpSegment(name: name, lines: lines.sublist(start)));
  return segments;
}

ApiRequest? _parseSegment(
  _HttpSegment segment,
  Map<String, String> variables,
  List<String> warnings,
) {
  final lines = segment.lines;
  var index = 0;

  // Variables, comments and ignored script blocks may precede the request.
  while (index < lines.length) {
    final line = lines[index];
    final trimmed = line.trim();
    if (trimmed.isEmpty || _isComment(trimmed)) {
      index++;
      continue;
    }
    if (_isDirectiveBlock(trimmed)) {
      index = _skipDirectiveBlock(lines, index);
      continue;
    }
    final variable = _variablePattern.firstMatch(trimmed);
    if (variable != null) {
      variables[variable.group(1)!] = _unquote(variable.group(2)!.trim());
      index++;
      continue;
    }
    break;
  }

  if (index >= lines.length) return null;

  final (method, rawUrl) = _parseRequestLine(lines[index]);
  index++;
  if (rawUrl.isEmpty) {
    warnings.add('Skipped a request with an empty URL.');
    return null;
  }

  final headers = <ApiKeyValue>[];
  ApiKeyValue? lastHeader;
  var bodyStartsAt = lines.length;

  while (index < lines.length) {
    final raw = lines[index];
    final trimmed = raw.trim();
    if (trimmed.isEmpty) {
      bodyStartsAt = index + 1;
      index++;
      break;
    }
    if (_isComment(trimmed)) {
      index++;
      continue;
    }
    if (_startsResponseHandler(trimmed)) {
      bodyStartsAt = lines.length;
      index = lines.length;
      break;
    }
    if (_startsBodyFileDirective(trimmed)) {
      warnings.add(
        'Ignored a body-from-file directive; the request has no body.',
      );
      index = _skipDirectiveBlock(lines, index);
      bodyStartsAt = lines.length;
      continue;
    }
    if (_isDirectiveBlock(trimmed)) {
      index = _skipDirectiveBlock(lines, index);
      continue;
    }
    if (raw.startsWith(' ') || raw.startsWith('\t')) {
      if (lastHeader != null) {
        lastHeader.value =
            '${lastHeader.value} ${_substitute(trimmed, variables)}'.trim();
        index++;
        continue;
      }
    }
    final header = _headerPattern.firstMatch(raw);
    if (header == null) {
      // Missing blank separator: treat the remainder as the body.
      bodyStartsAt = index;
      break;
    }
    lastHeader = ApiKeyValue(
      key: _substitute(header.group(1)!.trim(), variables),
      value: _substitute(header.group(2)!.trim(), variables),
    );
    headers.add(lastHeader);
    index++;
  }

  final bodyLines = <String>[];
  if (bodyStartsAt < lines.length) {
    for (var bodyIndex = bodyStartsAt; bodyIndex < lines.length; bodyIndex++) {
      final trimmed = lines[bodyIndex].trim();
      if (_startsResponseHandler(trimmed)) {
        break;
      }
      if (_startsBodyFileDirective(trimmed)) {
        warnings.add(
          'Ignored a body-from-file directive; the request has no body.',
        );
        break;
      }
      bodyLines.add(lines[bodyIndex]);
    }
  }
  while (bodyLines.isNotEmpty && bodyLines.last.trim().isEmpty) {
    bodyLines.removeLast();
  }
  // A response handler is normal .http content; it is ignored silently.

  final resolvedUrl = _substitute(rawUrl, variables);
  final (url, params) = splitUrlQuery(resolvedUrl);
  final name = segment.name.trim().isEmpty
      ? _fallbackRequestName(method, resolvedUrl)
      : _substitute(segment.name.trim(), variables);
  final bodyText = _substitute(bodyLines.join('\n'), variables).trimRight();
  final body = _bodyFor(headers, bodyText, warnings);

  return ApiRequest(
    name: name,
    spec: ApiRequestSpec(
      method: method,
      url: url,
      headers: headers,
      body: body,
    ),
    params: params,
  );
}

(String, String) _parseRequestLine(String raw) {
  final line = raw.trim();
  final match = _requestLinePattern.firstMatch(line);
  if (match != null) {
    final candidate = match.group(1)!.toUpperCase();
    if (apiMethods.contains(candidate)) {
      return (candidate, _stripHttpVersion(match.group(2)!.trim()));
    }
  }
  // A bare URL (or a URL containing `{{variables}}`) defaults to GET.
  return ('GET', _stripHttpVersion(line));
}

String _stripHttpVersion(String url) =>
    url.replaceFirst(_httpVersionSuffix, '').trim();

bool _isComment(String trimmed) =>
    trimmed.startsWith('#') || trimmed.startsWith('//');

bool _startsResponseHandler(String trimmed) => trimmed.startsWith('>');

bool _startsBodyFileDirective(String trimmed) =>
    RegExp(r'^<\s+\S').hasMatch(trimmed);

bool _isDirectiveBlock(String trimmed) =>
    trimmed.startsWith('<') || trimmed.startsWith('>');

/// Skip an unsupported script/directive block, including its `%}` terminator.
int _skipDirectiveBlock(List<String> lines, int index) {
  final start = lines[index].trim();
  if (start.contains('{%') && !start.contains('%}')) {
    var next = index + 1;
    while (next < lines.length) {
      final done = lines[next].contains('%}');
      next++;
      if (done) break;
    }
    return next;
  }
  return index + 1;
}

String _unquote(String value) {
  if (value.length >= 2) {
    final first = value[0];
    final last = value[value.length - 1];
    if ((first == '"' && last == '"') || (first == "'" && last == "'")) {
      return value.substring(1, value.length - 1);
    }
  }
  return value;
}

String _substitute(String text, Map<String, String> variables) {
  if (text.isEmpty || variables.isEmpty || !text.contains('{{')) return text;
  var result = text;
  // Variables may reference other variables; a few passes cover normal files
  // while a cycle simply stops at the last readable value.
  for (var pass = 0; pass < 8; pass++) {
    var changed = false;
    result = result.replaceAllMapped(_placeholderPattern, (match) {
      final name = match.group(1)!.trim();
      final value = variables[name];
      if (value == null) return match.group(0)!;
      changed = true;
      return value;
    });
    if (!changed) break;
  }
  return result;
}

ApiBody _bodyFor(
  List<ApiKeyValue> headers,
  String text,
  List<String> warnings,
) {
  if (text.trim().isEmpty) return ApiBody();
  String? contentType;
  for (final header in headers) {
    if (header.key.toLowerCase() == 'content-type') {
      contentType = header.value.toLowerCase();
      break;
    }
  }
  final looksJson =
      text.trimLeft().startsWith('{') || text.trimLeft().startsWith('[');
  if (contentType != null &&
      (contentType.contains('multipart/form-data') ||
          contentType.contains('boundary='))) {
    warnings.add(
      'A multipart body was imported as raw text; re-create the fields in '
      'the Body tab before sending.',
    );
    return ApiBody(mode: ApiBodyMode.raw, text: text);
  }
  final isJson = contentType == null ? looksJson : contentType.contains('json');
  return ApiBody(mode: isJson ? ApiBodyMode.json : ApiBodyMode.raw, text: text);
}

String _fallbackRequestName(String method, String url) {
  final withoutQuery = url.split('?').first.split('#').first;
  final withoutScheme = withoutQuery.replaceFirst(
    RegExp(r'^[A-Za-z][A-Za-z0-9+.-]*://'),
    '',
  );
  final segments = withoutScheme
      .split('/')
      .where((part) => part.isNotEmpty)
      .toList();
  if (segments.isNotEmpty) {
    final last = segments.last;
    if (last.isNotEmpty && !last.contains('{{') && !last.contains('}}')) {
      return last;
    }
  }
  final compact = '$method $url'.trim();
  return compact.isEmpty ? 'Imported request' : compact;
}
