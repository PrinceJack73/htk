/// In-app collection runner, data files and chained variable extraction.
///
/// The runner is deliberately UI-free: it turns a data file into iteration
/// variable sets, evaluates extraction rules against a response and formats a
/// redacted JSON report. The controller drives the actual sends so it can reuse
/// the request/document builder and the daemon client.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'api_models.dart';
import 'api_variables.dart';
import 'assertions.dart';

enum ApiRunReportFormat {
  json('json', 'JSON'),
  junit('xml', 'JUnit XML'),
  sarif('sarif', 'SARIF');

  const ApiRunReportFormat(this.extension, this.label);

  final String extension;
  final String label;
}

// ---------------------------------------------------------------------------
// Data files (CSV and JSON object arrays)
// ---------------------------------------------------------------------------

/// A data-file problem with an inline, user-facing message.
class ApiRunDataException implements Exception {
  const ApiRunDataException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Parsed iteration data. Rows always contain every column (missing cells are
/// empty strings) so `{{column}}` resolution is predictable.
class ApiRunData {
  const ApiRunData({
    required this.columns,
    required this.rows,
    required this.format,
  });

  final List<String> columns;
  final List<Map<String, String>> rows;

  /// `csv` or `json`; shown in the runner controls.
  final String format;

  int get length => rows.length;

  String get summary =>
      '$length ${length == 1 ? 'row' : 'rows'} · '
      '${columns.length} ${columns.length == 1 ? 'column' : 'columns'}';
}

/// Parse a CSV or JSON data file. [fileName] only selects the parser; the
/// content is otherwise sniffed when the extension is unknown.
ApiRunData parseApiRunData(String content, {String? fileName}) {
  final body = content.startsWith('\uFEFF') ? content.substring(1) : content;
  final name = (fileName ?? '').toLowerCase().trim();
  if (name.endsWith('.csv')) return _parseCsvData(body);
  if (name.endsWith('.json')) return _parseJsonData(body);
  final trimmed = body.trimLeft();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return _parseJsonData(body);
  }
  return _parseCsvData(body);
}

ApiRunData _parseCsvData(String content) {
  if (content.trim().isEmpty) {
    throw const ApiRunDataException('The CSV data file is empty.');
  }
  final records = <List<String>>[];
  var field = StringBuffer();
  var record = <String>[];
  var inQuotes = false;
  var index = 0;

  void endField() {
    record.add(field.toString());
    field = StringBuffer();
  }

  void endRecord() {
    endField();
    records.add(record);
    record = <String>[];
  }

  while (index < content.length) {
    final char = content[index];
    if (inQuotes) {
      if (char == '"') {
        if (index + 1 < content.length && content[index + 1] == '"') {
          field.write('"');
          index += 2;
          continue;
        }
        inQuotes = false;
        index++;
        continue;
      }
      field.write(char);
      index++;
      continue;
    }
    if (char == '"') {
      inQuotes = true;
      index++;
      continue;
    }
    if (char == ',') {
      endField();
      index++;
      continue;
    }
    if (char == '\r' || char == '\n') {
      if (char == '\r' &&
          index + 1 < content.length &&
          content[index + 1] == '\n') {
        index++;
      }
      endRecord();
      index++;
      continue;
    }
    field.write(char);
    index++;
  }
  if (inQuotes) {
    throw const ApiRunDataException(
      'The CSV data file has an unterminated quote.',
    );
  }
  if (field.isNotEmpty || record.isNotEmpty) endRecord();

  while (records.isNotEmpty &&
      records.last.every((cell) => cell.trim().isEmpty)) {
    records.removeLast();
  }
  if (records.isEmpty) {
    throw const ApiRunDataException('The CSV data file has no header row.');
  }

  final header = [for (final cell in records.first) cell.trim()];
  _validateColumns(header, 'CSV header');
  final rows = <Map<String, String>>[];
  for (var rowIndex = 1; rowIndex < records.length; rowIndex++) {
    final cells = records[rowIndex];
    if (cells.every((cell) => cell.trim().isEmpty)) continue;
    if (cells.length > header.length) {
      throw ApiRunDataException(
        'CSV row ${rowIndex + 1} has ${cells.length} cells but the header '
        'has ${header.length} columns.',
      );
    }
    final row = <String, String>{};
    for (var column = 0; column < header.length; column++) {
      row[header[column]] = column < cells.length ? cells[column] : '';
    }
    rows.add(row);
  }
  return ApiRunData(columns: header, rows: rows, format: 'csv');
}

ApiRunData _parseJsonData(String content) {
  Object? decoded;
  try {
    decoded = jsonDecode(content);
  } catch (error) {
    throw ApiRunDataException('JSON data is not valid: $error');
  }
  if (decoded is! List) {
    throw const ApiRunDataException(
      'JSON data must be an array of objects, e.g. [{"id": 1}].',
    );
  }
  if (decoded.isEmpty) {
    throw const ApiRunDataException('The JSON data array has no rows.');
  }
  final columns = <String>[];
  final seen = <String>{};
  final rows = <Map<String, String>>[];
  for (var rowIndex = 0; rowIndex < decoded.length; rowIndex++) {
    final entry = decoded[rowIndex];
    if (entry is! Map) {
      throw ApiRunDataException('JSON row ${rowIndex + 1} is not an object.');
    }
    final row = <String, String>{};
    for (final item in entry.entries) {
      final key = '${item.key}'.trim();
      if (key.isEmpty) {
        throw ApiRunDataException(
          'JSON row ${rowIndex + 1} has an empty column name.',
        );
      }
      if (seen.add(key)) columns.add(key);
      final value = item.value;
      row[key] = switch (value) {
        null => '',
        String() => value,
        num() || bool() => '$value',
        _ => throw ApiRunDataException(
          'JSON row ${rowIndex + 1} column "$key" must be a string, number, '
          'boolean or null.',
        ),
      };
    }
    rows.add(row);
  }
  _validateColumns(columns, 'JSON data');
  for (final row in rows) {
    for (final column in columns) {
      row.putIfAbsent(column, () => '');
    }
  }
  return ApiRunData(columns: columns, rows: rows, format: 'json');
}

void _validateColumns(List<String> columns, String label) {
  if (columns.isEmpty) {
    throw ApiRunDataException('$label has no columns.');
  }
  final seen = <String>{};
  for (final column in columns) {
    if (column.isEmpty) {
      throw ApiRunDataException('$label has an empty column name.');
    }
    if (!seen.add(column)) {
      throw ApiRunDataException('$label repeats the column "$column".');
    }
  }
}

// ---------------------------------------------------------------------------
// Extraction evaluation
// ---------------------------------------------------------------------------

/// One evaluated extraction rule.
class ApiExtractionResult {
  const ApiExtractionResult({
    required this.name,
    required this.source,
    required this.path,
    required this.found,
    this.value = '',
    this.error = '',
  });

  final String name;
  final ApiExtractionSource source;
  final String path;
  final bool found;

  /// String form of the extracted value (JSON objects/arrays are encoded).
  final String value;

  /// Why the rule could not run or the value was missing.
  final String error;

  bool get failed => !found || error.isNotEmpty;

  String get display {
    if (found) return value;
    return error.isEmpty ? '(missing)' : error;
  }
}

/// Evaluate extraction rules against one response.
///
/// Rules are independent: a missing path or malformed saved row fails only
/// that rule. JSON parsing is capped like assertions so a huge body cannot
/// freeze the UI.
List<ApiExtractionResult> evaluateApiExtractions(
  List<ApiExtraction> extractions, {
  required int status,
  List<ApiKeyValue> headers = const [],
  Uint8List? body,
  String? contentType,
  int maxJsonBytes = 2 * 1024 * 1024,
}) {
  if (extractions.isEmpty) return const [];
  final rowErrors = apiExtractionErrors(extractions);
  final bytes = body ?? Uint8List(0);
  _JsonDocument? json;
  final results = <ApiExtractionResult>[];

  for (var index = 0; index < extractions.length; index++) {
    final rule = extractions[index];
    final name = rule.trimmedName;
    final path = rule.trimmedPath;
    final rowError = rowErrors[index];
    if (rowError != null) {
      results.add(
        ApiExtractionResult(
          name: name.isEmpty ? rule.name : name,
          source: rule.source,
          path: path,
          found: false,
          error: rowError,
        ),
      );
      continue;
    }
    switch (rule.source) {
      case ApiExtractionSource.status:
        results.add(
          ApiExtractionResult(
            name: name,
            source: rule.source,
            path: path,
            found: true,
            value: '$status',
          ),
        );
      case ApiExtractionSource.header:
        final values = [
          for (final header in headers)
            if (header.key.trim().toLowerCase() == path.toLowerCase())
              header.value,
        ];
        if (values.isEmpty) {
          results.add(
            ApiExtractionResult(
              name: name,
              source: rule.source,
              path: path,
              found: false,
              error: 'Header "$path" is missing.',
            ),
          );
        } else {
          results.add(
            ApiExtractionResult(
              name: name,
              source: rule.source,
              path: path,
              found: true,
              value: values.join(', '),
            ),
          );
        }
      case ApiExtractionSource.json:
        json ??= _parseJsonDocument(bytes, maxJsonBytes);
        final parsed = json;
        if (parsed.error != null) {
          results.add(
            ApiExtractionResult(
              name: name,
              source: rule.source,
              path: path,
              found: false,
              error: parsed.error!,
            ),
          );
          continue;
        }
        final resolution = resolveApiJsonPath(parsed.value, path);
        if (resolution.error != null) {
          results.add(
            ApiExtractionResult(
              name: name,
              source: rule.source,
              path: path,
              found: false,
              error: resolution.error!,
            ),
          );
        } else if (!resolution.found) {
          results.add(
            ApiExtractionResult(
              name: name,
              source: rule.source,
              path: path,
              found: false,
              error: 'JSON path "$path" was not found.',
            ),
          );
        } else {
          results.add(
            ApiExtractionResult(
              name: name,
              source: rule.source,
              path: path,
              found: true,
              value: _extractionValue(resolution.value),
            ),
          );
        }
    }
  }
  return results;
}

class _JsonDocument {
  const _JsonDocument({required this.value, this.error});

  final Object? value;
  final String? error;
}

_JsonDocument _parseJsonDocument(Uint8List bytes, int maxBytes) {
  if (maxBytes <= 0 || bytes.length > maxBytes) {
    return const _JsonDocument(
      value: null,
      error: 'Response body is too large to parse for extraction.',
    );
  }
  var text = utf8.decode(bytes, allowMalformed: true);
  if (text.startsWith('\uFEFF')) text = text.substring(1);
  try {
    return _JsonDocument(value: jsonDecode(text));
  } catch (error) {
    return _JsonDocument(
      value: null,
      error: 'Response body is not JSON: $error',
    );
  }
}

String _extractionValue(Object? value) {
  if (value == null) return 'null';
  if (value is String) return value;
  if (value is num || value is bool) return '$value';
  try {
    return jsonEncode(value);
  } catch (_) {
    return '$value';
  }
}

// ---------------------------------------------------------------------------
// Run models and report
// ---------------------------------------------------------------------------

/// One request execution inside an iteration.
class ApiRunRow {
  ApiRunRow({
    required this.iteration,
    required this.requestId,
    required this.name,
    required this.method,
    required this.url,
    this.folderPath = '',
    this.totalAssertions = 0,
    this.totalExtractions = 0,
  });

  final int iteration;
  final String requestId;
  final String name;
  final String method;

  /// Request template (unresolved) so a report never contains secrets.
  final String url;
  final String folderPath;
  final int totalAssertions;
  final int totalExtractions;

  bool done = false;
  int status = 0;
  int durationMs = 0;
  String error = '';
  List<ApiTestResult> assertions = const [];
  List<ApiExtractionResult> extractions = const [];

  /// Extraction names that were missing or could not run.
  List<String> missingVariables = const [];

  /// Values written to the run scope for later requests in this iteration.
  Map<String, String> extracted = const {};

  int get passedAssertions =>
      assertions.where((result) => result.passed).length;
  int get failedAssertions =>
      assertions.where((result) => result.failed).length;

  bool get assertionFailed => failedAssertions > 0;
  bool get failed =>
      done &&
      (error.isNotEmpty || assertionFailed || missingVariables.isNotEmpty);
  bool get passed => done && !failed;
  String get assertionSummary =>
      '$passedAssertions passed / $failedAssertions failed';
}

/// One runner execution (a collection or folder, N iterations).
class ApiCollectionRun {
  ApiCollectionRun({
    required this.collectionId,
    required this.collectionName,
    required this.folderId,
    required this.folderName,
    required this.requestCount,
    required this.iterations,
    required this.dataFileName,
    required this.startedAt,
    required this.expectedRows,
  });

  final String collectionId;
  final String collectionName;
  final String? folderId;
  final String? folderName;
  final int requestCount;
  final int iterations;

  /// Basename only; the full path is never persisted in a report.
  final String? dataFileName;
  final DateTime startedAt;
  final int expectedRows;

  DateTime? finishedAt;
  bool finished = false;
  bool stopped = false;
  String? reportPath;
  String? reportError;
  final List<ApiRunRow> rows = [];

  int get passed => rows.where((row) => row.passed).length;
  int get failed => rows.where((row) => row.failed).length;
  int get completed => rows.where((row) => row.done).length;
  int get passedAssertions =>
      rows.fold(0, (total, row) => total + row.passedAssertions);
  int get failedAssertions =>
      rows.fold(0, (total, row) => total + row.failedAssertions);
  ApiRunRow? get current => rows.isEmpty ? null : rows.last;

  String get summary => '$passed passed / $failed failed';

  Map<String, dynamic> toJson({Iterable<String> secrets = const []}) {
    String redact(String value) => redactApiRunText(value, secrets);
    return {
      'format': 'htk-api-run',
      'version': 1,
      'collection': {'id': collectionId, 'name': redact(collectionName)},
      if (folderId != null)
        'folder': {'id': folderId, 'name': redact(folderName ?? '')},
      'started_at': startedAt.toUtc().toIso8601String(),
      if (finishedAt != null)
        'finished_at': finishedAt!.toUtc().toIso8601String(),
      'iterations': iterations,
      'data_file': dataFileName,
      'stopped': stopped,
      'summary': {
        'requests': rows.length,
        'passed': passed,
        'failed': failed,
        'assertions_passed': passedAssertions,
        'assertions_failed': failedAssertions,
      },
      'requests': [
        for (final row in rows)
          {
            'iteration': row.iteration,
            'name': redact(row.name),
            'request_id': row.requestId,
            if (row.folderPath.isNotEmpty) 'folder': redact(row.folderPath),
            'method': row.method,
            'url': redact(row.url),
            'status': row.status,
            'duration_ms': row.durationMs,
            'passed': row.passed,
            if (row.error.isNotEmpty) 'error': redact(row.error),
            'assertions': [
              for (final result in row.assertions)
                {
                  'name': redact(result.name),
                  'passed': result.passed,
                  'expected': redact(result.expected),
                  'actual': redact(result.actual),
                  'description': redact(result.description),
                },
            ],
            'extracted': [
              for (final result in row.extractions)
                {
                  'name': result.name,
                  'source': result.source.name,
                  'path': redact(result.path),
                  'found': result.found,
                  'value': _reportExtractionValue(result, secrets),
                  if (result.error.isNotEmpty) 'error': redact(result.error),
                },
            ],
            'missing_variables': [
              for (final name in row.missingVariables) name,
            ],
          },
      ],
    };
  }

  /// JUnit XML for CI test reporters. Failed requests and failed assertions
  /// become failure elements; request/assertion names, URLs and errors are
  /// redacted with the same secret list as the JSON report.
  String toJUnitXml({Iterable<String> secrets = const []}) {
    String redact(String value) => redactApiRunText(value, secrets);
    String redactUrl(String value) => _redactRunUrl(redact(value));
    final totalSeconds =
        rows.fold<int>(0, (sum, row) => sum + row.durationMs) / 1000;
    final out = StringBuffer()
      ..writeln('<?xml version="1.0" encoding="UTF-8"?>')
      ..writeln(
        '<testsuite name="${_xmlEscape(redact(collectionName))}" '
        'tests="${rows.length}" failures="$failed" skipped="0" '
        'time="${totalSeconds.toStringAsFixed(3)}">',
      );
    for (final row in rows) {
      final failures = <String>[
        if (row.error.isNotEmpty) redact(row.error),
        for (final assertion in row.assertions)
          if (assertion.failed)
            '${redact(assertion.name)}: expected '
                '${redact(assertion.expected)}, got ${redact(assertion.actual)}',
        for (final name in row.missingVariables)
          'Missing variable ${redact(name)}',
      ];
      final classname = row.folderPath.isEmpty
          ? redact(collectionName)
          : '${redact(collectionName)} / ${redact(row.folderPath)}';
      out.writeln(
        '  <testcase classname="${_xmlEscape(classname)}" '
        'name="${_xmlEscape(redact(row.name))}" '
        'time="${(row.durationMs / 1000).toStringAsFixed(3)}">',
      );
      if (failures.isNotEmpty) {
        out.writeln(
          '    <failure message="${_xmlEscape(failures.first)}">'
          '${_xmlEscape(failures.join('\n'))}</failure>',
        );
      }
      out
        ..writeln(
          '    <system-out>${_xmlEscape('${row.method} ${redactUrl(row.url)}\n'
          'status=${row.status} iteration=${row.iteration}')}</system-out>',
        )
        ..writeln('  </testcase>');
    }
    out.writeln('</testsuite>');
    return out.toString();
  }

  /// SARIF 2.1.0 for code-scanning/CI dashboards.
  String toSarif({Iterable<String> secrets = const []}) {
    String redact(String value) => redactApiRunText(value, secrets);
    String redactUrl(String value) => _redactRunUrl(redact(value));
    final results = <Map<String, dynamic>>[];
    for (final row in rows) {
      if (row.error.isNotEmpty) {
        results.add(
          _sarifResult(
            ruleId: 'htk-api-run-request',
            message: '${redact(row.name)}: ${redact(row.error)}',
            url: redactUrl(row.url),
            row: row,
          ),
        );
      }
      for (final assertion in row.assertions) {
        if (!assertion.failed) continue;
        results.add(
          _sarifResult(
            ruleId: 'htk-api-run-assertion',
            message:
                '${redact(row.name)} / ${redact(assertion.name)}: expected '
                '${redact(assertion.expected)}, got ${redact(assertion.actual)}',
            url: redactUrl(row.url),
            row: row,
          ),
        );
      }
    }
    return const JsonEncoder.withIndent('  ').convert({
      'version': '2.1.0',
      r'$schema': 'https://json.schemastore.org/sarif-2.1.0.json',
      'runs': [
        {
          'tool': {
            'driver': {
              'name': 'HTK API Runner',
              'informationUri': 'https://httptoolkit.com',
            },
          },
          'invocations': [
            {
              'executionSuccessful': failed == 0,
              'startTimeUtc': startedAt.toUtc().toIso8601String(),
              if (finishedAt != null)
                'endTimeUtc': finishedAt!.toUtc().toIso8601String(),
            },
          ],
          'results': results,
        },
      ],
    });
  }
}

Map<String, dynamic> _sarifResult({
  required String ruleId,
  required String message,
  required String url,
  required ApiRunRow row,
}) => {
  'ruleId': ruleId,
  'level': 'error',
  'message': {'text': message},
  'locations': [
    {
      'physicalLocation': {
        'artifactLocation': {'uri': url},
        'region': {'startLine': 1},
      },
    },
  ],
  'properties': {
    'iteration': row.iteration,
    'method': row.method,
    'status': row.status,
    'request': row.name,
  },
};

String _redactRunUrl(String value) => value.replaceAllMapped(
  RegExp(
    r'([?&](?:token|secret|password|passwd|api[_-]?key|access[_-]?token|'
    r'refresh[_-]?token)=)[^&#]+',
    caseSensitive: false,
  ),
  (match) => '${match.group(1)}[redacted]',
);

String _xmlEscape(String value) => value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

/// Report filename in the download directory.
///
/// The UTC timestamp keeps separate runs from overwriting each other; the
/// workspace appends `-1`, `-2`, … if two runs start in the same second.
String apiRunReportFileName(
  String collectionName, {
  DateTime? startedAt,
  ApiRunReportFormat format = ApiRunReportFormat.json,
}) {
  final at = (startedAt ?? DateTime.now()).toUtc();
  String two(int value) => value.toString().padLeft(2, '0');
  final stamp =
      '${at.year.toString().padLeft(4, '0')}${two(at.month)}${two(at.day)}'
      '-${two(at.hour)}${two(at.minute)}${two(at.second)}';
  return 'htk-run-${safeApiFileName(collectionName)}-$stamp.${format.extension}';
}

/// Extracted response values can be credentials too. Rules whose names look
/// sensitive are masked in the report even when the value never appeared in a
/// secret store.
String _reportExtractionValue(
  ApiExtractionResult result,
  Iterable<String> secrets,
) {
  if (!result.found) return '';
  final name = result.name.toLowerCase();
  const sensitive = [
    'token',
    'secret',
    'password',
    'passwd',
    'authorization',
    'cookie',
    'apikey',
    'api_key',
    'access_key',
    'private_key',
  ];
  if (sensitive.any(name.contains)) return apiSecretMask;
  return redactApiRunText(result.value, secrets);
}

final RegExp _sensitiveHeaderPattern = RegExp(
  r'(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+',
  caseSensitive: false,
);

final RegExp _sensitiveJsonFieldPattern = RegExp(
  r'("(?:authorization|proxy-authorization|cookie|set-cookie|token|'
  r'access_token|refresh_token|password|secret|client_secret)"\s*:\s*")'
  r'[^"]*(")',
  caseSensitive: false,
);

/// Redact known secret values plus Authorization/Cookie-looking text. Used for
/// every string written into a run report.
String redactApiRunText(String text, Iterable<String> secrets) {
  var result = text;
  // Longest first so a secret that contains another is masked completely.
  // Mask any non-empty value: even a very short session token must not leak.
  final ordered = [
    for (final secret in secrets)
      if (secret.isNotEmpty) secret,
  ]..sort((left, right) => right.length.compareTo(left.length));
  for (final secret in ordered) {
    result = result.replaceAll(secret, apiSecretMask);
  }
  result = result.replaceAllMapped(
    _sensitiveHeaderPattern,
    (match) => '${match.group(1)}: $apiSecretMask',
  );
  result = result.replaceAllMapped(
    _sensitiveJsonFieldPattern,
    (match) => '${match.group(1)}$apiSecretMask${match.group(2)}',
  );
  return result;
}
