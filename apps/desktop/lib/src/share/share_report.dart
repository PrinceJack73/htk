/// Redacted, shareable request reports.
///
/// The report is built from a captured exchange and is intended for bug
/// reports, chats and issue trackers. Credential-shaped headers, query
/// parameters and body fields are replaced before anything is rendered.
library;

import 'dart:convert';
import 'dart:io';

import '../../data/capture_sample.dart';
import '../api/api_models.dart';
import '../ui/capture_actions.dart';

enum ShareReportFormat {
  markdown('Markdown', 'md'),
  html('HTML', 'html');

  const ShareReportFormat(this.label, this.extension);

  final String label;
  final String extension;
}

const String redactedValue = '[redacted]';

/// Header/field names that must never leave the machine in a report.
final RegExp _sensitiveName = RegExp(
  r'(authorization|proxy-authorization|cookie|set-cookie|x-api[_-]?key|'
  r'api[_-]?key|x-auth-token|x-access-token|x-amz-security-token|'
  r'x-goog-api-key|access[_-]?token|refresh[_-]?token|token|secret|'
  r'passw(or)?d|credential|private[_-]?key|client[_-]?secret|'
  r'session[_-]?key)',
  caseSensitive: false,
);

final RegExp _bearerOrBasic = RegExp(
  r'\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+',
  caseSensitive: false,
);

final RegExp _jwt = RegExp(
  r'\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b',
);

final RegExp _keyValueSecret = RegExp(
  r'''(\b(?:access[_-]?token|refresh[_-]?token|token|secret|password|'''
  r'''passwd|api[_-]?key)\b\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)''',
  caseSensitive: false,
);

class RedactedBody {
  const RedactedBody({
    required this.text,
    required this.redactions,
    this.binary = false,
    this.truncated = false,
  });

  final String text;
  final int redactions;
  final bool binary;
  final bool truncated;
}

class RedactedText {
  const RedactedText(this.value, this.redactions);

  final String value;
  final int redactions;
}

class RedactedHeaders {
  const RedactedHeaders(this.value, this.redactions);

  final Map<String, String> value;
  final int redactions;
}

bool isSensitiveName(String name) => _sensitiveName.hasMatch(name);

/// Redacts user-info and sensitive query parameters while preserving the rest
/// of the URL byte-for-byte where possible.
RedactedText redactUrl(String url) {
  var redactions = 0;
  var redacted = url;

  final uri = Uri.tryParse(url);
  if (uri != null && uri.userInfo.isNotEmpty) {
    redacted = redacted.replaceFirst(uri.userInfo, redactedValue);
    redactions++;
  }

  final queryStart = redacted.indexOf('?');
  if (queryStart >= 0) {
    final fragmentStart = redacted.indexOf('#', queryStart);
    final queryEnd = fragmentStart < 0 ? redacted.length : fragmentStart;
    final query = redacted.substring(queryStart + 1, queryEnd);
    final parts = query.split('&');
    var changed = false;
    for (var index = 0; index < parts.length; index++) {
      final part = parts[index];
      if (part.isEmpty) continue;
      final equals = part.indexOf('=');
      final rawName = equals < 0 ? part : part.substring(0, equals);
      final name = Uri.decodeComponent(rawName);
      if (!isSensitiveName(name)) continue;
      parts[index] = equals < 0
          ? '$rawName=$redactedValue'
          : '$rawName=$redactedValue';
      redactions++;
      changed = true;
    }
    if (changed) {
      redacted =
          '${redacted.substring(0, queryStart + 1)}'
          '${parts.join('&')}'
          '${redacted.substring(queryEnd)}';
    }
  }
  return RedactedText(redacted, redactions);
}

RedactedHeaders redactHeaders(Map<String, String> headers) {
  var redactions = 0;
  final result = <String, String>{};
  for (final entry in headers.entries) {
    if (isSensitiveName(entry.key)) {
      result[entry.key] = redactedValue;
      redactions++;
      continue;
    }
    final scrubbed = redactText(entry.value);
    if (scrubbed.redactions > 0) redactions += scrubbed.redactions;
    result[entry.key] = scrubbed.value;
  }
  return RedactedHeaders(result, redactions);
}

RedactedText redactText(String text) {
  var redactions = 0;
  var output = text;
  output = output.replaceAllMapped(_bearerOrBasic, (match) {
    redactions++;
    return '${match.group(1)} $redactedValue';
  });
  output = output.replaceAllMapped(_jwt, (match) {
    redactions++;
    return redactedValue;
  });
  output = output.replaceAllMapped(_keyValueSecret, (match) {
    redactions++;
    return '${match.group(1)}$redactedValue';
  });
  return RedactedText(output, redactions);
}

/// Redacts a request/response body. JSON is walked key-by-key; forms replace
/// sensitive values; other text gets token/JWT/key-value scrubbing. Binary
/// payloads are replaced by a marker instead of leaking bytes.
RedactedBody redactBody(
  String? text,
  String? contentType, {
  int maxChars = 64 * 1024,
}) {
  if (text == null || text.isEmpty) {
    return const RedactedBody(text: '', redactions: 0);
  }
  if (_looksBinary(text)) {
    return const RedactedBody(
      text: '<binary body omitted from shared report>',
      redactions: 0,
      binary: true,
    );
  }

  var truncated = false;
  var work = text;
  if (work.length > maxChars) {
    work = work.substring(0, maxChars);
    truncated = true;
  }

  var redactions = 0;
  String redacted;
  if (!truncated && _looksJson(contentType, work)) {
    try {
      final decoded = jsonDecode(work);
      redacted = const JsonEncoder.withIndent('  ')
          .convert(_redactJson(decoded, () => redactions++));
    } on FormatException {
      final textResult = redactText(work);
      redacted = textResult.value;
      redactions += textResult.redactions;
    }
  } else if (_isForm(contentType)) {
    final formResult = _redactForm(work);
    redacted = formResult.value;
    redactions += formResult.redactions;
  } else {
    final textResult = redactText(work);
    redacted = textResult.value;
    redactions += textResult.redactions;
  }

  if (truncated) {
    redacted =
        '$redacted\n… [truncated at ${maxChars ~/ 1024} KiB for sharing]';
  }
  return RedactedBody(
    text: redacted,
    redactions: redactions,
    truncated: truncated,
  );
}

bool _looksBinary(String text) =>
    text.startsWith('<binary ') || text.contains('\uFFFD');

bool _looksJson(String? contentType, String text) {
  final type = (contentType ?? '').toLowerCase();
  if (type.contains('json')) return true;
  final trimmed = text.trimLeft();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

bool _isForm(String? contentType) => (contentType ?? '').toLowerCase().contains(
  'application/x-www-form-urlencoded',
);

Object? _redactJson(Object? value, void Function() count) {
  if (value is Map) {
    final result = <String, Object?>{};
    for (final entry in value.entries) {
      final key = '${entry.key}';
      if (isSensitiveName(key)) {
        count();
        result[key] = redactedValue;
      } else {
        result[key] = _redactJson(entry.value, count);
      }
    }
    return result;
  }
  if (value is List) {
    return [for (final item in value) _redactJson(item, count)];
  }
  if (value is String) {
    var redactions = 0;
    final result = redactText(value);
    redactions += result.redactions;
    for (var i = 0; i < redactions; i++) {
      count();
    }
    return result.value;
  }
  return value;
}

RedactedText _redactForm(String body) {
  var redactions = 0;
  final parts = body.split('&');
  for (var index = 0; index < parts.length; index++) {
    final part = parts[index];
    final equals = part.indexOf('=');
    if (equals < 0) continue;
    final rawName = part.substring(0, equals);
    String name;
    try {
      name = Uri.decodeComponent(rawName);
    } on FormatException {
      name = rawName;
    }
    if (!isSensitiveName(name)) continue;
    parts[index] = '$rawName=$redactedValue';
    redactions++;
  }
  return RedactedText(parts.join('&'), redactions);
}

String? _header(Map<String, String> headers, String name) {
  final lower = name.toLowerCase();
  for (final entry in headers.entries) {
    if (entry.key.toLowerCase() == lower) return entry.value;
  }
  return null;
}

/// A ready-to-share report. Rendering is done once so the preview and the
/// saved file are byte-identical.
class ShareReport {
  ShareReport._({
    required this.generatedAt,
    required this.markdown,
    required this.html,
    required this.redactions,
  });

  factory ShareReport.fromExchange({
    required CapturedExchange exchange,
    required String sessionLabel,
    required String appVersion,
    required String appBuild,
    required String platform,
    String? requestBody,
    String? responseBody,
    List<ApiComment> comments = const [],
    DateTime? generatedAt,
  }) {
    final now = generatedAt ?? DateTime.now();
    final url = redactUrl(
      capturedUrl(
        host: exchange.host,
        path: exchange.path,
        scheme: exchange.scheme.isEmpty ? null : exchange.scheme,
      ),
    );
    final requestHeaders = redactHeaders(exchange.requestHeaders);
    final responseHeaders = redactHeaders(exchange.responseHeaders);
    final request = redactBody(
      requestBody,
      _header(exchange.requestHeaders, 'content-type'),
    );
    final response = redactBody(
      responseBody ?? exchange.responseBody,
      _header(exchange.responseHeaders, 'content-type'),
    );
    final curl = buildCurlCommand(
      method: exchange.method,
      url: url.value,
      headers: requestHeaders.value,
      body: request.binary || request.text.isEmpty ? null : request.text,
    );
    final reportComments = <_ReportComment>[];
    var commentRedactions = 0;
    for (final comment in comments) {
      final text = redactText(comment.text);
      commentRedactions += text.redactions;
      reportComments.add(
        _ReportComment(
          author: comment.author.trim().isEmpty ? 'Unknown' : comment.author,
          text: text.value,
          createdAt: comment.createdAt,
        ),
      );
    }
    final redactions =
        url.redactions +
        requestHeaders.redactions +
        responseHeaders.redactions +
        request.redactions +
        response.redactions +
        commentRedactions;

    final data = _ReportData(
      generatedAt: now,
      sessionLabel: sessionLabel,
      appVersion: appVersion,
      appBuild: appBuild,
      platform: platform,
      exchange: exchange,
      url: url.value,
      requestHeaders: requestHeaders.value,
      responseHeaders: responseHeaders.value,
      requestBody: request.text,
      responseBody: response.text,
      requestTruncated: request.truncated,
      responseTruncated: response.truncated,
      comments: reportComments,
      curl: curl,
      redactions: redactions,
    );
    return ShareReport._(
      generatedAt: now,
      markdown: data.renderMarkdown(),
      html: data.renderHtml(),
      redactions: redactions,
    );
  }

  final DateTime generatedAt;
  final String markdown;
  final String html;
  final int redactions;

  String textFor(ShareReportFormat format) =>
      format == ShareReportFormat.markdown ? markdown : html;

  String fileName(ShareReportFormat format) {
    final utc = generatedAt.toUtc();
    String two(int value) => value.toString().padLeft(2, '0');
    final stamp =
        '${utc.year}${two(utc.month)}${two(utc.day)}T'
        '${two(utc.hour)}${two(utc.minute)}${two(utc.second)}Z';
    return 'htk-report-$stamp.${format.extension}';
  }
}

class _ReportComment {
  const _ReportComment({
    required this.author,
    required this.text,
    required this.createdAt,
  });

  final String author;
  final String text;
  final DateTime createdAt;
}

class _ReportData {
  const _ReportData({
    required this.generatedAt,
    required this.sessionLabel,
    required this.appVersion,
    required this.appBuild,
    required this.platform,
    required this.exchange,
    required this.url,
    required this.requestHeaders,
    required this.responseHeaders,
    required this.requestBody,
    required this.responseBody,
    required this.requestTruncated,
    required this.responseTruncated,
    required this.comments,
    required this.curl,
    required this.redactions,
  });

  final DateTime generatedAt;
  final String sessionLabel;
  final String appVersion;
  final String appBuild;
  final String platform;
  final CapturedExchange exchange;
  final String url;
  final Map<String, String> requestHeaders;
  final Map<String, String> responseHeaders;
  final String requestBody;
  final String responseBody;
  final bool requestTruncated;
  final bool responseTruncated;
  final List<_ReportComment> comments;
  final String curl;
  final int redactions;

  String get status =>
      exchange.status == 0 ? 'incomplete' : '${exchange.status}';

  String renderMarkdown() {
    final out = StringBuffer()
      ..writeln('# HTK request report')
      ..writeln()
      ..writeln(
        '> **Redacted:** $redactions sensitive value'
        '${redactions == 1 ? '' : 's'} replaced. Review before sharing.',
      )
      ..writeln()
      ..writeln('- **Generated:** ${_timestamp(generatedAt)}')
      ..writeln('- **HTK:** $appVersion ($appBuild)')
      ..writeln('- **Platform:** $platform')
      ..writeln(
        '- **Session:** ${sessionLabel.isEmpty ? '(none)' : sessionLabel}',
      )
      ..writeln()
      ..writeln('## Request')
      ..writeln()
      ..writeln('- **Method:** ${exchange.method}')
      ..writeln('- **URL:** $url')
      ..writeln('- **Status:** $status')
      ..writeln('- **Protocol:** ${exchange.protocol}')
      ..writeln('- **Duration:** ${exchange.durationMs} ms')
      ..writeln('- **Size:** ${exchange.size}')
      ..writeln()
      ..writeln('### Request headers')
      ..writeln();

    _writeHeaderBlock(out, requestHeaders);
    out
      ..writeln()
      ..writeln('### Request body')
      ..writeln();
    _writeBodyBlock(out, requestBody);
    if (requestTruncated) out.writeln('_Request body truncated for sharing._');
    if (comments.isNotEmpty) {
      out
        ..writeln()
        ..writeln('## Team comments')
        ..writeln();
      for (final comment in comments) {
        out
          ..writeln('### ${comment.author}')
          ..writeln('_${_timestamp(comment.createdAt)}_')
          ..writeln()
          ..writeln(comment.text)
          ..writeln();
      }
    }
    out
      ..writeln()
      ..writeln('## Response')
      ..writeln()
      ..writeln('### Response headers')
      ..writeln();
    _writeHeaderBlock(out, responseHeaders);
    out
      ..writeln()
      ..writeln('### Response body')
      ..writeln();
    _writeBodyBlock(out, responseBody);
    if (responseTruncated) {
      out.writeln('_Response body truncated for sharing._');
    }
    out
      ..writeln()
      ..writeln('## Reproduce with cURL')
      ..writeln()
      ..writeln('```sh')
      ..writeln(curl)
      ..writeln('```');
    return out.toString();
  }

  String renderHtml() {
    final out = StringBuffer()
      ..writeln('<!doctype html>')
      ..writeln('<html><head><meta charset="utf-8">')
      ..writeln('<title>HTK request report</title>')
      ..writeln('<style>')
      ..writeln(
        'body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",'
        'sans-serif;max-width:920px;margin:32px auto;padding:0 20px;'
        'color:#1d232b;background:#fff}',
      )
      ..writeln(
        'h1{font-size:22px}h2{margin-top:28px;border-bottom:1px solid #e4e8ee;'
        'padding-bottom:6px}pre{background:#f5f7fa;border:1px solid #e4e8ee;'
        'border-radius:6px;padding:12px;overflow:auto;white-space:pre-wrap;'
        'word-break:break-word}code{font-family:ui-monospace,SFMono-Regular,'
        'Menlo,monospace}.note{background:#fff7e6;border:1px solid #f2c46d;'
        'padding:10px 12px;border-radius:6px}',
      )
      ..writeln('</style></head><body>')
      ..writeln('<h1>HTK request report</h1>')
      ..writeln(
        '<p class="note"><strong>Redacted:</strong> $redactions sensitive '
        'value${redactions == 1 ? '' : 's'} replaced. Review before sharing.</p>',
      )
      ..writeln('<ul>')
      ..writeln(
        '<li><strong>Generated:</strong> ${_html(_timestamp(generatedAt))}</li>',
      )
      ..writeln(
        '<li><strong>HTK:</strong> ${_html('$appVersion ($appBuild)')}</li>',
      )
      ..writeln('<li><strong>Platform:</strong> ${_html(platform)}</li>')
      ..writeln(
        '<li><strong>Session:</strong> '
        '${_html(sessionLabel.isEmpty ? '(none)' : sessionLabel)}</li>',
      )
      ..writeln('</ul>')
      ..writeln('<h2>Request</h2>')
      ..writeln('<ul>')
      ..writeln('<li><strong>Method:</strong> ${_html(exchange.method)}</li>')
      ..writeln('<li><strong>URL:</strong> ${_html(url)}</li>')
      ..writeln('<li><strong>Status:</strong> ${_html(status)}</li>')
      ..writeln(
        '<li><strong>Protocol:</strong> ${_html(exchange.protocol)}</li>',
      )
      ..writeln('<li><strong>Duration:</strong> ${exchange.durationMs} ms</li>')
      ..writeln('<li><strong>Size:</strong> ${_html(exchange.size)}</li>')
      ..writeln('</ul>')
      ..writeln('<h3>Request headers</h3>');
    _writeHtmlHeaders(out, requestHeaders);
    out
      ..writeln('<h3>Request body</h3>')
      ..writeln('<pre><code>${_html(requestBody)}</code></pre>');
    if (requestTruncated) {
      out.writeln('<p><em>Request body truncated for sharing.</em></p>');
    }
    if (comments.isNotEmpty) {
      out.writeln('<h2>Team comments</h2>');
      for (final comment in comments) {
        out
          ..writeln('<h3>${_html(comment.author)}</h3>')
          ..writeln('<p><em>${_html(_timestamp(comment.createdAt))}</em></p>')
          ..writeln('<pre><code>${_html(comment.text)}</code></pre>');
      }
    }
    out
      ..writeln('<h2>Response</h2>')
      ..writeln('<h3>Response headers</h3>');
    _writeHtmlHeaders(out, responseHeaders);
    out
      ..writeln('<h3>Response body</h3>')
      ..writeln('<pre><code>${_html(responseBody)}</code></pre>');
    if (responseTruncated) {
      out.writeln('<p><em>Response body truncated for sharing.</em></p>');
    }
    out
      ..writeln('<h2>Reproduce with cURL</h2>')
      ..writeln('<pre><code>${_html(curl)}</code></pre>')
      ..writeln('</body></html>');
    return out.toString();
  }

  void _writeHeaderBlock(StringBuffer out, Map<String, String> headers) {
    if (headers.isEmpty) {
      out.writeln('_No headers captured._');
      return;
    }
    out.writeln('```http');
    for (final entry in headers.entries) {
      out.writeln('${entry.key}: ${entry.value}');
    }
    out.writeln('```');
  }

  void _writeHtmlHeaders(StringBuffer out, Map<String, String> headers) {
    if (headers.isEmpty) {
      out.writeln('<p><em>No headers captured.</em></p>');
      return;
    }
    out.writeln('<pre><code>');
    for (final entry in headers.entries) {
      out.writeln('${_html(entry.key)}: ${_html(entry.value)}');
    }
    out.writeln('</code></pre>');
  }

  void _writeBodyBlock(StringBuffer out, String body) {
    if (body.isEmpty) {
      out.writeln('_Empty._');
      return;
    }
    final fence = _fenceFor(body);
    out
      ..writeln(fence)
      ..writeln(body)
      ..writeln(fence);
  }
}

String _timestamp(DateTime time) {
  final local = time.toLocal();
  String two(int value) => value.toString().padLeft(2, '0');
  return '${local.year}-${two(local.month)}-${two(local.day)} '
      '${two(local.hour)}:${two(local.minute)}:${two(local.second)}';
}

String _fenceFor(String body) {
  var longest = 0;
  var run = 0;
  for (final code in body.codeUnits) {
    if (code == 0x60) {
      run++;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return '`' * (longest < 3 ? 3 : longest + 1);
}

String _html(String value) => const HtmlEscape().convert(value);

/// `~/Downloads`, created lazily by the caller; a temp directory is the
/// fallback when HOME is unavailable.
String defaultShareDirectory({String? home}) {
  final resolved =
      home ??
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'];
  if (resolved == null || resolved.isEmpty) {
    return Directory.systemTemp.path;
  }
  return '$resolved${Platform.pathSeparator}Downloads';
}
