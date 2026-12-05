/// JSON-backed interception rules shared with the daemon.
///
/// The wire format is the daemon's `rules.json`: flat rules with optional
/// fields, so empty strings here are omitted on the way out.
library;

import 'dart:convert';

class RuleHeader {
  const RuleHeader(this.name, this.value);

  final String name;
  final String value;

  Map<String, dynamic> toJson() => {'name': name, 'value': value};

  @override
  bool operator ==(Object other) =>
      other is RuleHeader && other.name == name && other.value == value;

  @override
  int get hashCode => Object.hash(name, value);

  static RuleHeader fromJson(Map<String, dynamic> json) =>
      RuleHeader(json['name'] as String? ?? '', json['value'] as String? ?? '');
}

class RuleMock {
  RuleMock({this.status = 200, this.headers = const [], this.body = ''});

  int status;
  List<RuleHeader> headers;
  String body;

  Map<String, dynamic> toJson() => {
    'status': status,
    'headers': [for (final header in headers) header.toJson()],
    'body': body,
  };

  static RuleMock fromJson(Map<String, dynamic> json) => RuleMock(
    status: (json['status'] as num?)?.toInt() ?? 200,
    headers: [
      for (final header in (json['headers'] as List? ?? const []))
        RuleHeader.fromJson(Map<String, dynamic>.from(header as Map)),
    ],
    body: json['body'] as String? ?? '',
  );
}

/// One scripted WebSocket frame. Exactly one payload travels on the wire:
/// `binary_base64` when set, otherwise `text` (an empty text frame is valid).
class RuleWebSocketFrame {
  RuleWebSocketFrame({this.text = '', this.binaryBase64 = ''});

  String text;
  String binaryBase64;

  bool get binary => binaryBase64.isNotEmpty;

  Map<String, dynamic> toJson() =>
      binary ? {'binary_base64': binaryBase64} : {'text': text};

  static RuleWebSocketFrame fromJson(Map<String, dynamic> json) {
    final binary = json['binary_base64'] as String? ?? '';
    // Binary wins when a hand-edited file sets both, mirroring request bodies.
    if (binary.isNotEmpty) return RuleWebSocketFrame(binaryBase64: binary);
    return RuleWebSocketFrame(text: json['text'] as String? ?? '');
  }
}

/// Scripted server-side WebSocket conversation for a matching upgrade.
class RuleWebSocketMock {
  RuleWebSocketMock({
    this.subprotocol = '',
    this.frames = const [],
    this.closeAfter = false,
  });

  String subprotocol;
  List<RuleWebSocketFrame> frames;
  bool closeAfter;

  Map<String, dynamic> toJson() => {
    if (subprotocol.isNotEmpty) 'subprotocol': subprotocol,
    'frames': [for (final frame in frames) frame.toJson()],
    'close_after': closeAfter,
  };

  static RuleWebSocketMock fromJson(Map<String, dynamic> json) =>
      RuleWebSocketMock(
        subprotocol: json['subprotocol'] as String? ?? '',
        frames: [
          for (final frame in (json['frames'] as List? ?? const []))
            RuleWebSocketFrame.fromJson(
              Map<String, dynamic>.from(frame as Map),
            ),
        ],
        closeAfter: json['close_after'] as bool? ?? false,
      );
}

/// Desktop-side conditions for a breakpoint.
///
/// The daemon still pauses first; these conditions decide whether the desktop
/// keeps the pause open or auto-continues it. Matching is deliberately simple
/// (no expression language): header names are exact and case-insensitive,
/// header values, bodies and URLs are case-insensitive substrings, and status
/// bounds are inclusive.
class PauseConditions {
  PauseConditions({
    this.requestHeaders = const [],
    this.requestBodyContains = '',
    this.responseHeaders = const [],
    this.responseBodyContains = '',
    this.statusMin,
    this.statusMax,
    this.urlContains = '',
  });

  List<RuleHeader> requestHeaders;
  String requestBodyContains;
  List<RuleHeader> responseHeaders;
  String responseBodyContains;
  int? statusMin;
  int? statusMax;
  String urlContains;

  bool get hasRequestConditions =>
      requestHeaders.isNotEmpty || requestBodyContains.trim().isNotEmpty;

  bool get hasResponseConditions =>
      responseHeaders.isNotEmpty ||
      responseBodyContains.trim().isNotEmpty ||
      statusMin != null ||
      statusMax != null;

  bool get hasUrlCondition => urlContains.trim().isNotEmpty;

  bool get isEmpty =>
      !hasRequestConditions && !hasResponseConditions && !hasUrlCondition;

  bool get isNotEmpty => !isEmpty;

  /// True when at least one condition applies to this pause direction.
  bool hasConditionsFor({required bool response}) =>
      hasUrlCondition ||
      (response ? hasResponseConditions : hasRequestConditions);

  PauseConditions copy() => PauseConditions.fromJson(toJson());

  Map<String, dynamic> toJson() => {
    if (requestHeaders.isNotEmpty)
      'request_headers': [for (final header in requestHeaders) header.toJson()],
    if (requestBodyContains.isNotEmpty)
      'request_body_contains': requestBodyContains,
    if (responseHeaders.isNotEmpty)
      'response_headers': [
        for (final header in responseHeaders) header.toJson(),
      ],
    if (responseBodyContains.isNotEmpty)
      'response_body_contains': responseBodyContains,
    if (statusMin != null) 'status_min': statusMin,
    if (statusMax != null) 'status_max': statusMax,
    if (urlContains.isNotEmpty) 'url_contains': urlContains,
  };

  static PauseConditions fromJson(Map<String, dynamic> json) => PauseConditions(
    requestHeaders: CaptureRule.headersFromJson(json['request_headers']),
    requestBodyContains: json['request_body_contains'] as String? ?? '',
    responseHeaders: CaptureRule.headersFromJson(json['response_headers']),
    responseBodyContains: json['response_body_contains'] as String? ?? '',
    statusMin: (json['status_min'] as num?)?.toInt(),
    statusMax: (json['status_max'] as num?)?.toInt(),
    urlContains: json['url_contains'] as String? ?? '',
  );

  /// Human-readable summary for one pause direction.
  String describeFor({required bool response}) {
    final parts = <String>[
      if (urlContains.trim().isNotEmpty) 'URL contains "${urlContains.trim()}"',
      if (response) ...[
        for (final header in responseHeaders)
          _describeHeader('response header', header),
        if (responseBodyContains.trim().isNotEmpty)
          'response body contains "${responseBodyContains.trim()}"',
        if (statusMin != null || statusMax != null)
          'status ${statusMin ?? 100}..${statusMax ?? 599}',
      ] else ...[
        for (final header in requestHeaders)
          _describeHeader('request header', header),
        if (requestBodyContains.trim().isNotEmpty)
          'request body contains "${requestBodyContains.trim()}"',
      ],
    ];
    return parts.join(' · ');
  }

  static String _describeHeader(String side, RuleHeader header) =>
      '$side ${header.name}'
      '${header.value.trim().isEmpty ? ' present' : ' contains "${header.value.trim()}"'}';
}

class CaptureRule {
  CaptureRule({
    this.id = '',
    this.name = '',
    this.enabled = true,
    this.host = '',
    this.hostRegex = '',
    this.method = '',
    this.pathContains = '',
    this.pathRegex = '',
    this.delayMs = 0,
    this.setRequestHeaders = const [],
    this.removeRequestHeaders = const [],
    this.requestBody = '',
    this.requestBodyBase64 = '',
    this.redirect = '',
    this.mock,
    this.mockSequence = const [],
    this.webSocketMock,
    this.setResponseHeaders = const [],
    this.removeResponseHeaders = const [],
    this.responseStatus,
    this.responseBody = '',
    this.responseBodyBase64 = '',
    this.pauseRequest = false,
    this.pauseResponse = false,
    this.pauseConditions,
  });

  String id;
  String name;
  bool enabled;
  String host;
  String hostRegex;
  String method;
  String pathContains;
  String pathRegex;
  int delayMs;
  List<RuleHeader> setRequestHeaders;
  List<String> removeRequestHeaders;
  String requestBody;
  String requestBodyBase64;
  String redirect;
  RuleMock? mock;
  List<RuleMock> mockSequence;
  RuleWebSocketMock? webSocketMock;
  List<RuleHeader> setResponseHeaders;
  List<String> removeResponseHeaders;
  int? responseStatus;
  String responseBody;
  String responseBodyBase64;
  bool pauseRequest;
  bool pauseResponse;
  PauseConditions? pauseConditions;

  PauseConditions get effectivePauseConditions =>
      pauseConditions ?? PauseConditions();

  bool get hasMock => mock != null || mockSequence.isNotEmpty;

  Map<String, dynamic> toJson() => {
    if (id.isNotEmpty) 'id': id,
    'name': name.isEmpty ? 'Untitled rule' : name,
    'enabled': enabled,
    if (host.isNotEmpty) 'host': host,
    if (hostRegex.isNotEmpty) 'host_regex': hostRegex,
    if (method.isNotEmpty) 'method': method,
    if (pathContains.isNotEmpty) 'path_contains': pathContains,
    if (pathRegex.isNotEmpty) 'path_regex': pathRegex,
    if (delayMs > 0) 'delay_ms': delayMs,
    if (setRequestHeaders.isNotEmpty)
      'set_request_headers': [
        for (final header in setRequestHeaders) header.toJson(),
      ],
    if (removeRequestHeaders.isNotEmpty)
      'remove_request_headers': removeRequestHeaders,
    if (requestBody.isNotEmpty) 'request_body': requestBody,
    if (requestBodyBase64.isNotEmpty) 'request_body_base64': requestBodyBase64,
    if (redirect.isNotEmpty) 'redirect': redirect,
    if (mock != null) 'mock': mock!.toJson(),
    if (mockSequence.isNotEmpty)
      'mock_sequence': [for (final response in mockSequence) response.toJson()],
    if (webSocketMock != null) 'mock_websocket': webSocketMock!.toJson(),
    if (setResponseHeaders.isNotEmpty)
      'set_response_headers': [
        for (final header in setResponseHeaders) header.toJson(),
      ],
    if (removeResponseHeaders.isNotEmpty)
      'remove_response_headers': removeResponseHeaders,
    if (responseStatus != null) 'response_status': responseStatus,
    if (responseBody.isNotEmpty) 'response_body': responseBody,
    if (responseBodyBase64.isNotEmpty)
      'response_body_base64': responseBodyBase64,
    if (pauseRequest) 'pause_request': true,
    if (pauseResponse) 'pause_response': true,
    // Desktop-only; the daemon ignores (and drops) this key.
    if (pauseConditions != null && pauseConditions!.isNotEmpty)
      'pause_conditions': pauseConditions!.toJson(),
  };

  static CaptureRule fromJson(Map<String, dynamic> json) => CaptureRule(
    id: json['id'] as String? ?? '',
    name: json['name'] as String? ?? '',
    enabled: json['enabled'] as bool? ?? true,
    host: json['host'] as String? ?? '',
    hostRegex: json['host_regex'] as String? ?? '',
    method: json['method'] as String? ?? '',
    pathContains: json['path_contains'] as String? ?? '',
    pathRegex: json['path_regex'] as String? ?? '',
    delayMs: (json['delay_ms'] as num?)?.toInt() ?? 0,
    setRequestHeaders: headersFromJson(json['set_request_headers']),
    removeRequestHeaders: namesFromJson(json['remove_request_headers']),
    requestBody: json['request_body'] as String? ?? '',
    requestBodyBase64: json['request_body_base64'] as String? ?? '',
    redirect: json['redirect'] as String? ?? '',
    mock: json['mock'] == null
        ? null
        : RuleMock.fromJson(Map<String, dynamic>.from(json['mock'] as Map)),
    mockSequence: [
      for (final response in (json['mock_sequence'] as List? ?? const []))
        if (response is Map)
          RuleMock.fromJson(Map<String, dynamic>.from(response)),
    ],
    webSocketMock: json['mock_websocket'] == null
        ? null
        : RuleWebSocketMock.fromJson(
            Map<String, dynamic>.from(json['mock_websocket'] as Map),
          ),
    setResponseHeaders: headersFromJson(json['set_response_headers']),
    removeResponseHeaders: namesFromJson(json['remove_response_headers']),
    responseStatus: (json['response_status'] as num?)?.toInt(),
    responseBody: json['response_body'] as String? ?? '',
    responseBodyBase64: json['response_body_base64'] as String? ?? '',
    pauseRequest: json['pause_request'] as bool? ?? false,
    pauseResponse: json['pause_response'] as bool? ?? false,
    pauseConditions: json['pause_conditions'] == null
        ? null
        : PauseConditions.fromJson(
            Map<String, dynamic>.from(json['pause_conditions'] as Map),
          ),
  );

  CaptureRule copy() => CaptureRule.fromJson(toJson());

  static List<RuleHeader> headersFromJson(Object? value) => [
    for (final header in (value as List? ?? const []))
      RuleHeader.fromJson(Map<String, dynamic>.from(header as Map)),
  ];

  static List<String> namesFromJson(Object? value) => [
    for (final name in (value as List? ?? const [])) name.toString(),
  ];
}

/// Parse the daemon's rules document.
List<CaptureRule> parseRules(String json) {
  if (json.trim().isEmpty) return [];
  final decoded = jsonDecode(json);
  final rules = (decoded as Map<String, dynamic>)['rules'] as List? ?? const [];
  return [
    for (final rule in rules)
      CaptureRule.fromJson(Map<String, dynamic>.from(rule as Map)),
  ];
}

/// Serialise rules in the daemon's document format.
String encodeRules(List<CaptureRule> rules) =>
    const JsonEncoder.withIndent('  ').convert({
      'rules': [for (final rule in rules) rule.toJson()],
    });

/// Parse `Name: value` lines (blank lines and malformed rows are skipped).
List<RuleHeader> parseHeaderBlock(String text) => [
  for (final line in text.split('\n'))
    if (line.contains(':') &&
        line.substring(0, line.indexOf(':')).trim().isNotEmpty)
      RuleHeader(
        line.substring(0, line.indexOf(':')).trim(),
        line.substring(line.indexOf(':') + 1).trim(),
      ),
];

String headerBlock(List<RuleHeader> headers) =>
    headers.map((header) => '${header.name}: ${header.value}').join('\n');

List<String> parseNameBlock(String text) => [
  for (final line in text.split('\n'))
    if (line.trim().isNotEmpty) line.trim(),
];

String nameBlock(List<String> names) => names.join('\n');

/// `null` when [pattern] is empty or compiles as a Dart [RegExp].
String? regexProblem(String pattern) {
  if (pattern.isEmpty) return null;
  try {
    RegExp(pattern);
    return null;
  } on FormatException catch (error) {
    return error.message;
  }
}

/// Decode standard base64, tolerating whitespace and omitted padding.
///
/// The daemon accepts the standard alphabet only (not URL-safe), so `-` and
/// `_` are rejected here too. Returns `null` for malformed input.
List<int>? decodeStandardBase64(String value) {
  final compact = value.replaceAll(RegExp(r'\s+'), '');
  if (compact.isEmpty) return const [];
  if (!RegExp(r'^[A-Za-z0-9+/]*={0,2}$').hasMatch(compact)) return null;
  final remainder = compact.length % 4;
  if (remainder == 1) return null;
  final padded = remainder == 0 ? compact : compact + ('=' * (4 - remainder));
  try {
    return base64Decode(padded);
  } on FormatException {
    return null;
  }
}

/// `null` when [value] is empty or decodes as standard base64.
String? base64Problem(String value) =>
    decodeStandardBase64(value) == null ? 'not valid standard base64' : null;

/// Validate a text/base64 body pair.
///
/// Base64 overrides text on the wire, so both may be present; the text is
/// still checked for UTF-8 encodability. The returned message is for the
/// base64 half when it is malformed, otherwise for the text half.
String? bodyPairProblem(String text, String base64) {
  final encoded = base64Problem(base64);
  if (encoded != null) return 'base64 body: $encoded';
  try {
    utf8.encode(text);
  } on ArgumentError {
    return 'text body is not valid UTF-8';
  }
  return null;
}

/// Every problem the daemon would reject for [rule], in display order.
List<String> validateRule(CaptureRule rule) {
  final problems = <String>[];

  final hostPattern = regexProblem(rule.hostRegex);
  if (hostPattern != null) problems.add('host regex: $hostPattern');
  final pathPattern = regexProblem(rule.pathRegex);
  if (pathPattern != null) problems.add('path regex: $pathPattern');

  final requestBodyProblem = bodyPairProblem(
    rule.requestBody,
    rule.requestBodyBase64,
  );
  if (requestBodyProblem != null) {
    problems.add('request $requestBodyProblem');
  }
  final responseBodyProblem = bodyPairProblem(
    rule.responseBody,
    rule.responseBodyBase64,
  );
  if (responseBodyProblem != null) {
    problems.add('response $responseBodyProblem');
  }

  if (rule.delayMs < 0) problems.add('delay must not be negative');

  final mock = rule.mock;
  if (mock != null && (mock.status < 100 || mock.status > 599)) {
    problems.add('mock status ${mock.status} is outside 100..599');
  }
  for (var i = 0; i < rule.mockSequence.length; i++) {
    final response = rule.mockSequence[i];
    if (response.status < 100 || response.status > 599) {
      problems.add(
        'mock sequence response ${i + 1} status ${response.status} '
        'is outside 100..599',
      );
    }
  }
  final status = rule.responseStatus;
  if (status != null && (status < 100 || status > 599)) {
    problems.add('response status $status is outside 100..599');
  }

  final conditions = rule.effectivePauseConditions;
  final pauseMin = conditions.statusMin;
  final pauseMax = conditions.statusMax;
  if (pauseMin != null && (pauseMin < 100 || pauseMin > 599)) {
    problems.add('pause status min $pauseMin is outside 100..599');
  }
  if (pauseMax != null && (pauseMax < 100 || pauseMax > 599)) {
    problems.add('pause status max $pauseMax is outside 100..599');
  }
  if (pauseMin != null && pauseMax != null && pauseMin > pauseMax) {
    problems.add('pause status range $pauseMin..$pauseMax is reversed');
  }
  if (rule.redirect.isNotEmpty) {
    final uri = Uri.tryParse(rule.redirect);
    if (uri == null ||
        (uri.scheme != 'http' && uri.scheme != 'https') ||
        uri.host.isEmpty) {
      problems.add('redirect must be an absolute http(s) URL');
    }
  }

  final webSocket = rule.webSocketMock;
  if (webSocket != null) {
    for (var i = 0; i < webSocket.frames.length; i++) {
      final frame = webSocket.frames[i];
      if (!frame.binary) continue;
      final problem = base64Problem(frame.binaryBase64);
      if (problem != null) {
        problems.add('WebSocket frame ${i + 1} $problem');
      }
    }
  }

  return problems;
}

/// Outcome of importing a pasted rules document.
class RulesParseResult {
  const RulesParseResult(this.rules, this.problems);

  final List<CaptureRule> rules;
  final List<String> problems;

  bool get ok => problems.isEmpty;
}

/// Validate a pasted document without touching the daemon. The document is
/// replaced only when [ok]; malformed JSON, non-object rules, invalid regexes
/// and malformed base64 are all reported instead of throwing.
RulesParseResult parseRulesDocument(String json) {
  if (json.trim().isEmpty) return const RulesParseResult([], []);
  final Object? decoded;
  try {
    decoded = jsonDecode(json);
  } on FormatException catch (error) {
    return RulesParseResult(const [], ['Invalid JSON: ${error.message}']);
  }
  if (decoded is! Map) {
    return const RulesParseResult([], [
      'Expected a JSON object with a "rules" array',
    ]);
  }
  final raw = decoded['rules'];
  if (raw != null && raw is! List) {
    return const RulesParseResult([], ['"rules" must be an array']);
  }
  final rules = <CaptureRule>[];
  final problems = <String>[];
  final items = raw as List? ?? const [];
  for (var index = 0; index < items.length; index++) {
    final item = items[index];
    if (item is! Map) {
      problems.add('Rule ${index + 1}: expected an object');
      continue;
    }
    try {
      final rule = CaptureRule.fromJson(Map<String, dynamic>.from(item));
      for (final problem in validateRule(rule)) {
        problems.add('Rule ${index + 1}: $problem');
      }
      rules.add(rule);
    } catch (error) {
      problems.add('Rule ${index + 1}: $error');
    }
  }
  return RulesParseResult(rules, problems);
}
