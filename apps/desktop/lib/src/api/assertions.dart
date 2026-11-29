/// Declarative response assertions for the API testing client.
///
/// The engine is deliberately pure Dart: no widgets, no network and no new
/// packages. An assertion describes one check (status, response time, header,
/// body or content type); [evaluateApiAssertions] turns a batch of them into
/// pass/fail results and never throws, even for malformed saved documents.
///
/// Body checks are capped: JSON is parsed only when the body is at most
/// [ApiAssertionLimits.maxJsonBytes] and at most
/// [ApiAssertionLimits.maxAssertions] enabled checks run per batch. Anything
/// over a cap fails with a descriptive result instead of freezing the UI.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'api_history.dart';
import 'api_models.dart';

/// The part of a response an assertion inspects.
enum ApiAssertionType {
  status('Status'),
  duration('Response time'),
  header('Header'),
  body('Body'),
  contentType('Content type');

  const ApiAssertionType(this.label);

  /// Human label used by the tests view.
  final String label;

  /// Operators this type accepts, in menu order.
  List<ApiAssertionOperator> get operators => switch (this) {
    ApiAssertionType.status => const [
      ApiAssertionOperator.equals,
      ApiAssertionOperator.inRange,
      ApiAssertionOperator.oneOf,
    ],
    ApiAssertionType.duration => const [
      ApiAssertionOperator.lessThan,
      ApiAssertionOperator.atMost,
    ],
    ApiAssertionType.header => const [
      ApiAssertionOperator.exists,
      ApiAssertionOperator.equals,
      ApiAssertionOperator.contains,
    ],
    ApiAssertionType.body => const [
      ApiAssertionOperator.contains,
      ApiAssertionOperator.equalsJson,
      ApiAssertionOperator.jsonPathExists,
      ApiAssertionOperator.jsonPathEquals,
      ApiAssertionOperator.jsonPathContains,
    ],
    ApiAssertionType.contentType => const [ApiAssertionOperator.contains],
  };
}

/// Comparison used by an assertion. The type decides which are legal.
enum ApiAssertionOperator {
  equals('equals'),
  inRange('in range / class'),
  oneOf('one of'),
  lessThan('less than'),
  atMost('at most'),
  exists('exists'),
  contains('contains'),
  equalsJson('equals JSON'),
  jsonPathExists('JSON path exists'),
  jsonPathEquals('JSON path equals'),
  jsonPathContains('JSON path contains');

  const ApiAssertionOperator(this.label);

  /// Lower-case fragment used in descriptions and menus.
  final String label;
}

/// One declarative check, stored alongside a request.
///
/// Field meanings depend on [type]/[operator]:
/// - status: `expected` is a code (`200`), a class/range goes in `target`
///   (`2xx` or `200-299`), and `oneOf` accepts `200, 201` or a JSON array.
/// - duration: `expected` is milliseconds.
/// - header: `target` is the header name and `expected` the value.
/// - body: `contains` uses `expected` as text; `equalsJson` parses `expected`;
///   JSON-path operators use `target` for the path.
/// - content type: `expected` is a substring.
class ApiAssertion {
  ApiAssertion({
    String? id,
    this.name = '',
    this.type = ApiAssertionType.status,
    this.target = '',
    this.operator = ApiAssertionOperator.equals,
    this.expected = '200',
    this.enabled = true,
  }) : id = id ?? apiNewId('ast');

  final String id;
  String name;
  ApiAssertionType type;
  String target;
  ApiAssertionOperator operator;
  String expected;
  bool enabled;

  /// User name when present, otherwise a description of the check.
  String get displayName {
    final trimmed = name.trim();
    return trimmed.isEmpty ? describeApiAssertion(this) : trimmed;
  }

  ApiAssertion copy({
    String? id,
    String? name,
    ApiAssertionType? type,
    String? target,
    ApiAssertionOperator? operator,
    String? expected,
    bool? enabled,
  }) => ApiAssertion(
    id: id ?? this.id,
    name: name ?? this.name,
    type: type ?? this.type,
    target: target ?? this.target,
    operator: operator ?? this.operator,
    expected: expected ?? this.expected,
    enabled: enabled ?? this.enabled,
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'type': type.name,
    'target': target,
    'operator': operator.name,
    'expected': expected,
    'enabled': enabled,
  };

  /// Tolerant reader: unknown types/operators fall back to a legal pair and
  /// add a warning instead of rejecting the request.
  factory ApiAssertion.fromJson(Object? raw, {List<String>? warnings}) {
    final map = raw is Map ? Map<String, dynamic>.from(raw) : const {};
    final rawType = _text(map['type']).trim();
    final type = ApiAssertionType.values.firstWhere(
      (value) => value.name == rawType,
      orElse: () {
        if (rawType.isNotEmpty) {
          warnings?.add('Unsupported assertion type "$rawType"; using status.');
        }
        return ApiAssertionType.status;
      },
    );
    final rawOperator = _text(map['operator']).trim();
    final matches = type.operators
        .where((value) => value.name == rawOperator)
        .toList(growable: false);
    final operator = matches.isEmpty ? type.operators.first : matches.first;
    if (rawOperator.isNotEmpty && matches.isEmpty) {
      warnings?.add(
        'Assertion operator "$rawOperator" is not valid for ${type.label}; '
        'using ${operator.name}.',
      );
    }

    final id = _text(map['id']).trim();
    return ApiAssertion(
      id: id.isEmpty ? null : id,
      name: _text(map['name']),
      type: type,
      target: _text(map['target']),
      operator: operator,
      expected: _expectedText(map['expected']),
      enabled: _enabled(map['enabled']),
    );
  }

  static String _text(Object? value) => value is String ? value : '$value';

  static String _expectedText(Object? value) {
    if (value == null) return '';
    if (value is String) return value;
    if (value is num || value is bool) return '$value';
    try {
      return jsonEncode(value);
    } catch (_) {
      return '$value';
    }
  }

  static bool _enabled(Object? value) {
    if (value is bool) return value;
    if (value is num) return value != 0;
    if (value is String) {
      final lower = value.toLowerCase();
      if (lower == 'false' || lower == '0') return false;
    }
    return true;
  }
}

/// One evaluated assertion. [description] is always safe to show: it explains
/// the check and, on failure, why it failed (missing path, bad JSON, caps…).
class ApiTestResult {
  const ApiTestResult({
    required this.assertionId,
    required this.name,
    required this.passed,
    this.expected = '',
    this.actual = '',
    this.description = '',
  });

  /// Empty for engine-level results such as the assertion-batch cap.
  final String assertionId;
  final String name;
  final bool passed;
  final String expected;
  final String actual;
  final String description;

  bool get failed => !passed;
}

/// Evaluation budgets. Both are intentionally conservative because assertions
/// run on the UI isolate after a response arrives.
class ApiAssertionLimits {
  const ApiAssertionLimits({
    this.maxAssertions = 100,
    this.maxJsonBytes = 2 * 1024 * 1024,
  });

  final int maxAssertions;
  final int maxJsonBytes;
}

/// Evaluate every enabled assertion against one response.
///
/// Disabled assertions are skipped. At most [limits.maxAssertions] enabled
/// assertions run; the rest produce a single failing result so the truncation
/// is visible in the tests view. Body JSON is parsed once per batch.
List<ApiTestResult> evaluateApiAssertions(
  List<ApiAssertion> assertions, {
  required int status,
  required int durationMs,
  List<ApiKeyValue> headers = const [],
  Uint8List? body,
  String? contentType,
  ApiAssertionLimits limits = const ApiAssertionLimits(),
}) {
  final context = _EvaluationContext(
    status: status,
    durationMs: durationMs,
    headers: headers,
    body: body ?? Uint8List(0),
    explicitContentType: contentType,
    limits: limits,
  );
  final results = <ApiTestResult>[];
  final enabled = [
    for (final assertion in assertions)
      if (assertion.enabled) assertion,
  ];
  final cap = limits.maxAssertions < 0 ? 0 : limits.maxAssertions;
  final runnable = enabled.length > cap ? enabled.sublist(0, cap) : enabled;

  for (final assertion in runnable) {
    try {
      results.add(_evaluate(assertion, context));
    } catch (error) {
      results.add(
        _failure(
          assertion,
          description: 'Could not evaluate "${assertion.displayName}": $error',
        ),
      );
    }
  }

  if (enabled.length > cap) {
    final skipped = enabled.length - cap;
    results.add(
      ApiTestResult(
        assertionId: '',
        name: 'Assertion limit',
        passed: false,
        expected: 'at most $cap enabled assertions',
        actual: '${enabled.length} enabled',
        description:
            'Only the first $cap enabled assertions were evaluated; '
            '$skipped ${skipped == 1 ? 'assertion was' : 'assertions were'} '
            'skipped.',
      ),
    );
  }
  return results;
}

/// Convenience wrapper for a completed send.
List<ApiTestResult> evaluateApiResponse(
  ApiResponseView response,
  List<ApiAssertion> assertions, {
  ApiAssertionLimits limits = const ApiAssertionLimits(),
}) => evaluateApiAssertions(
  assertions,
  status: response.status,
  durationMs: response.durationMs,
  headers: response.headers,
  body: response.body,
  contentType: response.headerValue('content-type'),
  limits: limits,
);

// ---------------------------------------------------------------------------
// Assertion builders (Postman-style snippets, without scripts)
// ---------------------------------------------------------------------------

/// `status equals [status]` (the common `pm.response.to.have.status(200)`).
ApiAssertion buildStatusAssertion(
  int status, {
  String? name,
  bool enabled = true,
}) => ApiAssertion(
  name: name ?? '',
  type: ApiAssertionType.status,
  operator: ApiAssertionOperator.equals,
  expected: '$status',
  enabled: enabled,
);

/// `status in [range]`, where range is `2xx` or `200-299`.
ApiAssertion buildStatusRangeAssertion(
  String range, {
  String? name,
  bool enabled = true,
}) => ApiAssertion(
  name: name ?? '',
  type: ApiAssertionType.status,
  operator: ApiAssertionOperator.inRange,
  target: range,
  expected: '',
  enabled: enabled,
);

/// `duration at most [maxMs]` (a response-time check).
ApiAssertion buildResponseTimeAssertion(
  int maxMs, {
  String? name,
  bool enabled = true,
}) => ApiAssertion(
  name: name ?? '',
  type: ApiAssertionType.duration,
  operator: ApiAssertionOperator.atMost,
  expected: '$maxMs',
  enabled: enabled,
);

/// `header [name] contains [text]`.
ApiAssertion buildHeaderContainsAssertion(
  String name,
  String text, {
  String? assertionName,
  bool enabled = true,
}) => ApiAssertion(
  name: assertionName ?? '',
  type: ApiAssertionType.header,
  target: name,
  operator: ApiAssertionOperator.contains,
  expected: text,
  enabled: enabled,
);

/// `JSON path [path] equals [expected]` (serialized as JSON when possible).
ApiAssertion buildJsonPathEqualsAssertion(
  String path,
  Object? expected, {
  String? name,
  bool enabled = true,
}) => ApiAssertion(
  name: name ?? '',
  type: ApiAssertionType.body,
  target: path,
  operator: ApiAssertionOperator.jsonPathEquals,
  expected: _jsonText(expected),
  enabled: enabled,
);

/// `JSON path [path] exists`.
ApiAssertion buildJsonPathExistsAssertion(
  String path, {
  String? name,
  bool enabled = true,
}) => ApiAssertion(
  name: name ?? '',
  type: ApiAssertionType.body,
  target: path,
  operator: ApiAssertionOperator.jsonPathExists,
  expected: '',
  enabled: enabled,
);

/// `content type contains [text]`.
ApiAssertion buildContentTypeAssertion(
  String text, {
  String? name,
  bool enabled = true,
}) => ApiAssertion(
  name: name ?? '',
  type: ApiAssertionType.contentType,
  operator: ApiAssertionOperator.contains,
  expected: text,
  enabled: enabled,
);

/// Build the usual Postman-style set in a stable order: status, time,
/// content type, headers, then JSON paths.
List<ApiAssertion> buildPostmanAssertions({
  int? status,
  int? maxDurationMs,
  String? contentTypeContains,
  Map<String, String> headerContains = const {},
  Map<String, Object?> jsonPathEquals = const {},
}) => [
  if (status != null) buildStatusAssertion(status),
  if (maxDurationMs != null) buildResponseTimeAssertion(maxDurationMs),
  if (contentTypeContains != null)
    buildContentTypeAssertion(contentTypeContains),
  for (final entry in headerContains.entries)
    buildHeaderContainsAssertion(entry.key, entry.value),
  for (final entry in jsonPathEquals.entries)
    buildJsonPathEqualsAssertion(entry.key, entry.value),
];

String _jsonText(Object? value) {
  try {
    return jsonEncode(value);
  } catch (_) {
    return '$value';
  }
}

/// Human sentence for an assertion, used as its default name.
String describeApiAssertion(ApiAssertion assertion) {
  final target = assertion.target.trim();
  final expected = assertion.expected.trim();
  switch (assertion.type) {
    case ApiAssertionType.status:
      return switch (assertion.operator) {
        ApiAssertionOperator.inRange => 'Status in $target',
        ApiAssertionOperator.oneOf => 'Status one of [$expected]',
        _ => 'Status equals $expected',
      };
    case ApiAssertionType.duration:
      return 'Response time ${assertion.operator.label} $expected ms';
    case ApiAssertionType.header:
      final value = expected.isEmpty ? '' : ' "$expected"';
      return 'Header "$target" ${assertion.operator.label}$value';
    case ApiAssertionType.body:
      return switch (assertion.operator) {
        ApiAssertionOperator.contains => 'Body contains "$expected"',
        ApiAssertionOperator.equalsJson => 'Body equals JSON',
        ApiAssertionOperator.jsonPathExists => 'Body path "$target" exists',
        ApiAssertionOperator.jsonPathEquals =>
          'Body path "$target" equals $expected',
        ApiAssertionOperator.jsonPathContains =>
          'Body path "$target" contains $expected',
        _ => 'Body ${assertion.operator.label} $expected',
      };
    case ApiAssertionType.contentType:
      return 'Content type contains "$expected"';
  }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

ApiTestResult _evaluate(ApiAssertion assertion, _EvaluationContext context) {
  if (!assertion.type.operators.contains(assertion.operator)) {
    return _failure(
      assertion,
      description:
          'Operator "${assertion.operator.name}" is not valid for '
          '${assertion.type.label}.',
    );
  }
  switch (assertion.type) {
    case ApiAssertionType.status:
      return _evaluateStatus(assertion, context);
    case ApiAssertionType.duration:
      return _evaluateDuration(assertion, context);
    case ApiAssertionType.header:
      return _evaluateHeader(assertion, context);
    case ApiAssertionType.body:
      return _evaluateBody(assertion, context);
    case ApiAssertionType.contentType:
      return _evaluateContentType(assertion, context);
  }
}

ApiTestResult _evaluateStatus(
  ApiAssertion assertion,
  _EvaluationContext context,
) {
  final expected = assertion.expected.trim();
  switch (assertion.operator) {
    case ApiAssertionOperator.equals:
      final code = int.tryParse(expected);
      if (code == null) {
        return _failure(
          assertion,
          description: 'Status code "$expected" is not an integer.',
          expected: expected,
          actual: '${context.status}',
        );
      }
      return _result(
        assertion,
        context.status == code,
        expected: '$code',
        actual: '${context.status}',
        failure: 'Status ${context.status} is not $code.',
      );
    case ApiAssertionOperator.inRange:
      final rawRange = assertion.target.trim().isEmpty
          ? assertion.expected.trim()
          : assertion.target.trim();
      final range = _parseStatusRange(rawRange);
      if (range.error != null) {
        return _failure(
          assertion,
          description: 'Status range: ${range.error}',
          expected: rawRange,
          actual: '${context.status}',
        );
      }
      final passed =
          context.status >= range.min! && context.status <= range.max!;
      return _result(
        assertion,
        passed,
        expected: range.label!,
        actual: '${context.status}',
        failure: 'Status ${context.status} is outside ${range.label}.',
      );
    case ApiAssertionOperator.oneOf:
      final codes = _parseStatusList(expected);
      if (codes.error != null) {
        return _failure(
          assertion,
          description: 'Status list: ${codes.error}',
          expected: expected,
          actual: '${context.status}',
        );
      }
      final passed = codes.values!.contains(context.status);
      return _result(
        assertion,
        passed,
        expected: codes.values!.join(', '),
        actual: '${context.status}',
        failure: 'Status ${context.status} is not one of the listed codes.',
      );
    default:
      return _failure(assertion, description: 'Unsupported status operator.');
  }
}

ApiTestResult _evaluateDuration(
  ApiAssertion assertion,
  _EvaluationContext context,
) {
  final parsed = _parseMilliseconds(assertion.expected);
  if (parsed.error != null) {
    return _failure(
      assertion,
      description: 'Response time: ${parsed.error}',
      expected: assertion.expected.trim(),
      actual: '${context.durationMs} ms',
    );
  }
  final limit = parsed.value!;
  final passed = switch (assertion.operator) {
    ApiAssertionOperator.lessThan => context.durationMs < limit,
    ApiAssertionOperator.atMost => context.durationMs <= limit,
    _ => false,
  };
  final comparison = assertion.operator == ApiAssertionOperator.lessThan
      ? '<'
      : '≤';
  return _result(
    assertion,
    passed,
    expected: '$comparison $limit ms',
    actual: '${context.durationMs} ms',
    failure:
        'Response took ${context.durationMs} ms, not $comparison $limit ms.',
  );
}

ApiTestResult _evaluateHeader(
  ApiAssertion assertion,
  _EvaluationContext context,
) {
  final name = assertion.target.trim();
  if (name.isEmpty) {
    return _failure(assertion, description: 'Header name is empty.');
  }
  final values = context.headerValues(name);
  final joined = values.join(', ');
  final expected = assertion.expected.trim();
  switch (assertion.operator) {
    case ApiAssertionOperator.exists:
      return _result(
        assertion,
        values.isNotEmpty,
        expected: 'present',
        actual: values.isEmpty ? '(missing)' : joined,
        failure: 'Header "$name" is missing.',
      );
    case ApiAssertionOperator.equals:
      if (expected.isEmpty) {
        return _failure(
          assertion,
          description: 'Header value to match is empty.',
          expected: expected,
          actual: values.isEmpty ? '(missing)' : joined,
        );
      }
      final passed =
          values.any((value) => value == expected) || joined == expected;
      return _result(
        assertion,
        passed,
        expected: expected,
        actual: values.isEmpty ? '(missing)' : joined,
        failure: 'Header "$name" does not equal "$expected".',
      );
    case ApiAssertionOperator.contains:
      if (expected.isEmpty) {
        return _failure(
          assertion,
          description: 'Header text to match is empty.',
          expected: expected,
          actual: values.isEmpty ? '(missing)' : joined,
        );
      }
      final passed =
          values.any((value) => value.contains(expected)) ||
          joined.contains(expected);
      return _result(
        assertion,
        passed,
        expected: 'contains "$expected"',
        actual: values.isEmpty ? '(missing)' : joined,
        failure: 'Header "$name" does not contain "$expected".',
      );
    default:
      return _failure(assertion, description: 'Unsupported header operator.');
  }
}

ApiTestResult _evaluateBody(
  ApiAssertion assertion,
  _EvaluationContext context,
) {
  switch (assertion.operator) {
    case ApiAssertionOperator.contains:
      final text = assertion.expected.trim();
      if (text.isEmpty) {
        return _failure(assertion, description: 'Body text to match is empty.');
      }
      final bodyText = context.bodyText;
      return _result(
        assertion,
        bodyText.contains(text),
        expected: 'contains "$text"',
        actual: _previewText(bodyText),
        failure: 'Body does not contain "$text".',
      );
    case ApiAssertionOperator.equalsJson:
      return _evaluateJsonBody(assertion, context);
    case ApiAssertionOperator.jsonPathExists:
    case ApiAssertionOperator.jsonPathEquals:
    case ApiAssertionOperator.jsonPathContains:
      return _evaluateJsonPath(assertion, context);
    default:
      return _failure(assertion, description: 'Unsupported body operator.');
  }
}

ApiTestResult _evaluateJsonBody(
  ApiAssertion assertion,
  _EvaluationContext context,
) {
  final actual = context.jsonBody;
  if (actual.error != null) {
    return _failure(
      assertion,
      description: actual.error!,
      expected: assertion.expected,
      actual: actual.capped ? '(not parsed)' : '(invalid JSON)',
    );
  }
  final expectedRaw = assertion.expected.trim();
  if (expectedRaw.isEmpty) {
    return _failure(
      assertion,
      description: 'Expected JSON is empty.',
      expected: '',
      actual: _preview(actual.value),
    );
  }
  Object? expected;
  try {
    expected = jsonDecode(expectedRaw);
  } catch (error) {
    return _failure(
      assertion,
      description: 'Expected JSON is not valid: $error',
      expected: expectedRaw,
      actual: _preview(actual.value),
    );
  }
  final passed = _deepEquals(actual.value, expected);
  return _result(
    assertion,
    passed,
    expected: _preview(expected),
    actual: _preview(actual.value),
    failure: 'Response JSON does not structurally equal the expected value.',
  );
}

ApiTestResult _evaluateJsonPath(
  ApiAssertion assertion,
  _EvaluationContext context,
) {
  final path = assertion.target.trim();
  if (path.isEmpty) {
    return _failure(assertion, description: 'JSON path is empty.');
  }
  final body = context.jsonBody;
  if (body.error != null) {
    return _failure(
      assertion,
      description: body.error!,
      expected: path,
      actual: body.capped ? '(not parsed)' : '(invalid JSON)',
    );
  }
  final resolution = resolveApiJsonPath(body.value, path);
  if (resolution.error != null) {
    return _failure(
      assertion,
      description: resolution.error!,
      expected: path,
      actual: '(invalid path)',
    );
  }
  if (!resolution.found) {
    return _failure(
      assertion,
      description: 'JSON path "$path" was not found.',
      expected: assertion.operator == ApiAssertionOperator.jsonPathExists
          ? '$path exists'
          : assertion.expected,
      actual: '(missing)',
    );
  }
  final actual = resolution.value;
  switch (assertion.operator) {
    case ApiAssertionOperator.jsonPathExists:
      return _result(
        assertion,
        true,
        expected: '$path exists',
        actual: _preview(actual),
      );
    case ApiAssertionOperator.jsonPathEquals:
      final expected = _decodeExpected(assertion.expected);
      return _result(
        assertion,
        _deepEquals(actual, expected),
        expected: _preview(expected),
        actual: _preview(actual),
        failure: 'JSON path "$path" does not equal the expected value.',
      );
    case ApiAssertionOperator.jsonPathContains:
      final expected = _decodeExpected(assertion.expected);
      final passed = _valueContains(actual, expected, assertion.expected);
      return _result(
        assertion,
        passed,
        expected: _preview(expected),
        actual: _preview(actual),
        failure: 'JSON path "$path" does not contain the expected value.',
      );
    default:
      return _failure(
        assertion,
        description: 'Unsupported JSON path operator.',
      );
  }
}

ApiTestResult _evaluateContentType(
  ApiAssertion assertion,
  _EvaluationContext context,
) {
  final expected = assertion.expected.trim();
  if (expected.isEmpty) {
    return _failure(assertion, description: 'Content type text is empty.');
  }
  final actual = context.contentType;
  final passed =
      actual != null && actual.toLowerCase().contains(expected.toLowerCase());
  return _result(
    assertion,
    passed,
    expected: 'contains "$expected" (case-insensitive)',
    actual: actual == null || actual.isEmpty ? '(missing)' : actual,
    failure: 'Content type does not contain "$expected".',
  );
}

ApiTestResult _result(
  ApiAssertion assertion,
  bool passed, {
  required String expected,
  required String actual,
  String? failure,
}) => ApiTestResult(
  assertionId: assertion.id,
  name: assertion.displayName,
  passed: passed,
  expected: expected,
  actual: actual,
  description: passed
      ? assertion.displayName
      : (failure ?? assertion.displayName),
);

ApiTestResult _failure(
  ApiAssertion assertion, {
  required String description,
  String expected = '',
  String actual = '',
}) => ApiTestResult(
  assertionId: assertion.id,
  name: assertion.displayName,
  passed: false,
  expected: expected,
  actual: actual,
  description: description,
);

class _EvaluationContext {
  _EvaluationContext({
    required this.status,
    required this.durationMs,
    required this.headers,
    required this.body,
    required this.explicitContentType,
    required this.limits,
  });

  final int status;
  final int durationMs;
  final List<ApiKeyValue> headers;
  final Uint8List body;
  final String? explicitContentType;
  final ApiAssertionLimits limits;

  String? _bodyTextCache;
  _JsonBody? _jsonBodyCache;

  String get bodyText =>
      _bodyTextCache ??= utf8.decode(body, allowMalformed: true);

  String? get contentType {
    final explicit = explicitContentType?.trim();
    if (explicit != null && explicit.isNotEmpty) return explicit;
    final fromHeader = headerValues('content-type');
    return fromHeader.isEmpty ? null : fromHeader.first;
  }

  List<String> headerValues(String name) {
    final lower = name.trim().toLowerCase();
    return [
      for (final header in headers)
        if (header.key.trim().toLowerCase() == lower) header.value,
    ];
  }

  _JsonBody get jsonBody {
    final cached = _jsonBodyCache;
    if (cached != null) return cached;
    final max = limits.maxJsonBytes;
    if (max <= 0 || body.length > max) {
      return _jsonBodyCache = _JsonBody(
        value: null,
        error:
            'Response body is ${_describeBytes(body.length)}, above the '
            '${_describeBytes(max < 0 ? 0 : max)} JSON parse cap.',
        capped: true,
      );
    }
    var text = bodyText;
    if (text.startsWith('\uFEFF')) text = text.substring(1);
    try {
      return _jsonBodyCache = _JsonBody(value: jsonDecode(text));
    } catch (error) {
      return _jsonBodyCache = _JsonBody(
        value: null,
        error: 'Response body is not valid JSON: $error',
      );
    }
  }
}

class _JsonBody {
  const _JsonBody({required this.value, this.error, this.capped = false});

  final Object? value;
  final String? error;
  final bool capped;
}

// ---------------------------------------------------------------------------
// JSON path subset: `a.b`, `items[0].id`, `["a b"]`, optional leading `$`
// ---------------------------------------------------------------------------

/// Result of reading [path] from a decoded JSON document.
class ApiJsonPathResolution {
  const ApiJsonPathResolution.found(this.value) : found = true, error = null;
  const ApiJsonPathResolution.missing()
    : found = false,
      value = null,
      error = null;
  const ApiJsonPathResolution.invalid(String this.error)
    : found = false,
      value = null;

  final bool found;
  final Object? value;

  /// Non-null when the path itself is malformed, so callers can show a clear
  /// error instead of treating it as a missing value.
  final String? error;

  bool get isValid => error == null;
}

/// Resolve the supported JSON-path subset.
///
/// Supported: dot keys (`user.name`), array indexes (`items[0]`), quoted keys
/// (`["a b"]`, `user["a b"]`), chained segments and an optional leading `$`.
/// No filters, wildcards, recursive descent or functions are supported.
///
/// Pass [syntaxOnly] to validate the path grammar without a document (used by
/// the extraction editor before a response exists).
ApiJsonPathResolution resolveApiJsonPath(
  Object? document,
  String path, {
  bool syntaxOnly = false,
}) {
  final source = path.trim();
  if (source.isEmpty || source == r'$') {
    return ApiJsonPathResolution.found(document);
  }
  var index = source.startsWith(r'$') ? 1 : 0;
  var current = document;
  String invalid(String message) => 'Invalid JSON path "$path": $message';

  while (index < source.length) {
    final char = source[index];
    if (char == '.') {
      index++;
      if (index >= source.length) {
        return ApiJsonPathResolution.invalid(
          invalid('expected a key after "." at position ${index - 1}'),
        );
      }
      final start = index;
      while (index < source.length &&
          source[index] != '.' &&
          source[index] != '[') {
        index++;
      }
      final key = source.substring(start, index).trim();
      if (key.isEmpty) {
        return ApiJsonPathResolution.invalid(
          invalid('empty key at position $start'),
        );
      }
      final step = syntaxOnly
          ? const _PathStep.found(null)
          : _readKey(current, key);
      if (step.error != null) {
        return ApiJsonPathResolution.invalid(invalid(step.error!));
      }
      if (!step.found) return const ApiJsonPathResolution.missing();
      current = step.value;
      continue;
    }
    if (char == '[') {
      index++;
      while (index < source.length && source[index].trim().isEmpty) {
        index++;
      }
      if (index >= source.length) {
        return ApiJsonPathResolution.invalid(invalid('unterminated "["'));
      }
      final quote = source[index];
      if (quote == '"' || quote == "'") {
        index++;
        final buffer = StringBuffer();
        var closed = false;
        while (index < source.length) {
          final value = source[index++];
          if (value == quote) {
            closed = true;
            break;
          }
          if (value == r'\') {
            if (index >= source.length) {
              return ApiJsonPathResolution.invalid(
                invalid('unterminated escape in quoted key'),
              );
            }
            final escape = source[index++];
            if (escape == 'u') {
              if (index + 4 > source.length) {
                return ApiJsonPathResolution.invalid(
                  invalid('incomplete unicode escape in quoted key'),
                );
              }
              final hex = source.substring(index, index + 4);
              final code = int.tryParse(hex, radix: 16);
              if (code == null) {
                return ApiJsonPathResolution.invalid(
                  invalid('invalid unicode escape "\\u$hex"'),
                );
              }
              buffer.writeCharCode(code);
              index += 4;
            } else {
              buffer.write(switch (escape) {
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                'b' => '\b',
                'f' => '\f',
                _ => escape,
              });
            }
          } else {
            buffer.write(value);
          }
        }
        if (!closed) {
          return ApiJsonPathResolution.invalid(
            invalid('unterminated quoted key'),
          );
        }
        while (index < source.length && source[index].trim().isEmpty) {
          index++;
        }
        if (index >= source.length || source[index] != ']') {
          return ApiJsonPathResolution.invalid(
            invalid('expected "]" after quoted key'),
          );
        }
        index++;
        final step = syntaxOnly
            ? const _PathStep.found(null)
            : _readKey(current, buffer.toString());
        if (step.error != null) {
          return ApiJsonPathResolution.invalid(invalid(step.error!));
        }
        if (!step.found) return const ApiJsonPathResolution.missing();
        current = step.value;
        continue;
      }

      final start = index;
      while (index < source.length && source[index] != ']') {
        index++;
      }
      if (index >= source.length) {
        return ApiJsonPathResolution.invalid(invalid('unterminated "["'));
      }
      final raw = source.substring(start, index).trim();
      index++;
      if (raw.isEmpty) {
        return ApiJsonPathResolution.invalid(invalid('empty array index'));
      }
      if (!RegExp(r'^\d+$').hasMatch(raw)) {
        return ApiJsonPathResolution.invalid(
          invalid('array index "$raw" is not a non-negative integer'),
        );
      }
      final position = int.tryParse(raw);
      if (position == null) {
        return ApiJsonPathResolution.invalid(
          invalid('array index "$raw" is too large'),
        );
      }
      if (current is List) {
        if (position >= current.length) {
          return const ApiJsonPathResolution.missing();
        }
        current = current[position];
      } else if (!syntaxOnly) {
        return ApiJsonPathResolution.invalid(
          invalid('cannot index ${_jsonType(current)} with [$raw]'),
        );
      }
      continue;
    }
    if (index == 0) {
      final start = index;
      while (index < source.length &&
          source[index] != '.' &&
          source[index] != '[') {
        index++;
      }
      final key = source.substring(start, index).trim();
      if (key.isEmpty) {
        return ApiJsonPathResolution.invalid(
          invalid('empty key at position $start'),
        );
      }
      final step = syntaxOnly
          ? const _PathStep.found(null)
          : _readKey(current, key);
      if (step.error != null) {
        return ApiJsonPathResolution.invalid(invalid(step.error!));
      }
      if (!step.found) return const ApiJsonPathResolution.missing();
      current = step.value;
      continue;
    }
    return ApiJsonPathResolution.invalid(
      invalid('unexpected "$char" at position $index'),
    );
  }
  return ApiJsonPathResolution.found(current);
}

/// Validate only the grammar of a JSON path, without a document. Returns null
/// when the path is usable and a human-readable message otherwise.
String? validateApiJsonPathSyntax(String path) {
  final trimmed = path.trim();
  if (trimmed.isEmpty) return 'JSON path is empty.';
  return resolveApiJsonPath(null, trimmed, syntaxOnly: true).error;
}

class _PathStep {
  const _PathStep.found(this.value) : found = true, error = null;
  const _PathStep.missing() : found = false, value = null, error = null;
  const _PathStep.invalid(this.error) : found = false, value = null;

  final bool found;
  final Object? value;
  final String? error;
}

_PathStep _readKey(Object? current, String key) {
  if (current is Map) {
    if (current.containsKey(key)) return _PathStep.found(current[key]);
    return const _PathStep.missing();
  }
  return _PathStep.invalid('cannot read key "$key" from ${_jsonType(current)}');
}

String _jsonType(Object? value) {
  if (value == null) return 'null';
  if (value is Map) return 'an object';
  if (value is List) return 'an array';
  if (value is String) return 'a string';
  if (value is num) return 'a number';
  if (value is bool) return 'a boolean';
  return 'a ${value.runtimeType}';
}

bool _valueContains(Object? actual, Object? expected, String expectedRaw) {
  if (actual is String) {
    final text = expected is String ? expected : expectedRaw.trim();
    return actual.contains(text);
  }
  if (actual is List) {
    return actual.any((value) => _deepEquals(value, expected));
  }
  if (actual is Map) {
    if (expected is String) return actual.containsKey(expected);
    return actual.values.any((value) => _deepEquals(value, expected));
  }
  final text = expected is String ? expected : expectedRaw.trim();
  return '${actual ?? 'null'}'.contains(text);
}

Object? _decodeExpected(String raw) {
  final text = raw.trim();
  if (text.isEmpty) return '';
  try {
    return jsonDecode(text);
  } catch (_) {
    return raw;
  }
}

bool _deepEquals(Object? left, Object? right) {
  if (identical(left, right)) return true;
  if (left is num && right is num) return left == right;
  if (left is List && right is List) {
    if (left.length != right.length) return false;
    for (var index = 0; index < left.length; index++) {
      if (!_deepEquals(left[index], right[index])) return false;
    }
    return true;
  }
  if (left is Map && right is Map) {
    if (left.length != right.length) return false;
    for (final entry in left.entries) {
      if (!right.containsKey(entry.key)) return false;
      if (!_deepEquals(entry.value, right[entry.key])) return false;
    }
    return true;
  }
  return left == right;
}

String _preview(Object? value) {
  if (value == null) return 'null';
  final text = value is String ? jsonEncode(value) : _jsonText(value);
  return text.length > 300 ? '${text.substring(0, 300)}…' : text;
}

String _previewText(String text) {
  final flat = text.replaceAll(RegExp(r'\s+'), ' ').trim();
  return flat.length > 120 ? '${flat.substring(0, 120)}…' : flat;
}

String _describeBytes(int bytes) {
  const kib = 1024;
  const mib = 1024 * 1024;
  if (bytes >= mib) {
    return '${(bytes / mib).toStringAsFixed(1)} MiB';
  }
  if (bytes >= kib) {
    return '${(bytes / kib).toStringAsFixed(1)} KiB';
  }
  return '$bytes B';
}

class _StatusRange {
  const _StatusRange(this.min, this.max, this.label) : error = null;
  const _StatusRange.error(this.error) : min = null, max = null, label = null;

  final int? min;
  final int? max;
  final String? label;
  final String? error;
}

_StatusRange _parseStatusRange(String raw) {
  final text = raw
      .trim()
      .toLowerCase()
      .replaceAll('–', '-')
      .replaceAll('—', '-');
  if (text.isEmpty) {
    return const _StatusRange.error(
      'range/class is empty (use 2xx or 200-299)',
    );
  }
  final classMatch = RegExp(r'^([1-5])xx$').firstMatch(text);
  if (classMatch != null) {
    final start = int.parse(classMatch.group(1)!) * 100;
    return _StatusRange(start, start + 99, '${start ~/ 100}xx');
  }
  final rangeMatch = RegExp(r'^(\d{1,3})\s*(?:-|\.\.)\s*(\d{1,3})$')
      .firstMatch(text);
  if (rangeMatch != null) {
    final min = int.parse(rangeMatch.group(1)!);
    final max = int.parse(rangeMatch.group(2)!);
    if (min > max) {
      return const _StatusRange.error('range start is greater than its end');
    }
    return _StatusRange(min, max, '$min-$max');
  }
  final exact = RegExp(r'^\d{3}$').firstMatch(text);
  if (exact != null) {
    final code = int.parse(text);
    return _StatusRange(code, code, '$code');
  }
  return const _StatusRange.error('expected 2xx or a range like 200-299');
}

class _StatusList {
  const _StatusList(this.values) : error = null;
  const _StatusList.error(this.error) : values = null;

  final List<int>? values;
  final String? error;
}

_StatusList _parseStatusList(String raw) {
  final text = raw.trim();
  if (text.isEmpty) {
    return const _StatusList.error('list is empty');
  }
  final parts = <String>[];
  if (text.startsWith('[')) {
    try {
      final decoded = jsonDecode(text);
      if (decoded is! List) {
        return const _StatusList.error('expected a JSON array of status codes');
      }
      for (final value in decoded) {
        if (value is num && value == value.toInt()) {
          parts.add('${value.toInt()}');
        } else if (value is String) {
          parts.add(value);
        } else {
          return const _StatusList.error(
            'status list items must be whole numbers or strings',
          );
        }
      }
    } catch (error) {
      return _StatusList.error('invalid JSON array: $error');
    }
  } else {
    parts.addAll(text.split(','));
  }
  final codes = <int>[];
  for (final part in parts) {
    final value = int.tryParse(part.trim());
    if (value == null) {
      return _StatusList.error('"${part.trim()}" is not a status code');
    }
    codes.add(value);
  }
  if (codes.isEmpty) return const _StatusList.error('list is empty');
  return _StatusList(codes);
}

class _Milliseconds {
  const _Milliseconds(this.value) : error = null;
  const _Milliseconds.error(this.error) : value = null;

  final int? value;
  final String? error;
}

_Milliseconds _parseMilliseconds(String raw) {
  var text = raw.trim().toLowerCase();
  if (text.endsWith('ms')) text = text.substring(0, text.length - 2).trim();
  if (text.isEmpty) {
    return const _Milliseconds.error('milliseconds are empty');
  }
  final value = int.tryParse(text);
  if (value == null) {
    return _Milliseconds.error('"${raw.trim()}" is not an integer');
  }
  if (value < 0) {
    return const _Milliseconds.error('milliseconds must not be negative');
  }
  return _Milliseconds(value);
}
