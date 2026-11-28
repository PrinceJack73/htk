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

class CaptureRule {
  CaptureRule({
    this.id = '',
    this.name = '',
    this.enabled = true,
    this.host = '',
    this.method = '',
    this.pathContains = '',
    this.delayMs = 0,
    this.setRequestHeaders = const [],
    this.removeRequestHeaders = const [],
    this.redirect = '',
    this.mock,
    this.setResponseHeaders = const [],
    this.removeResponseHeaders = const [],
    this.responseStatus,
    this.responseBody = '',
    this.responseBodyBase64 = '',
    this.pauseRequest = false,
    this.pauseResponse = false,
  });

  String id;
  String name;
  bool enabled;
  String host;
  String method;
  String pathContains;
  int delayMs;
  List<RuleHeader> setRequestHeaders;
  List<String> removeRequestHeaders;
  String redirect;
  RuleMock? mock;
  List<RuleHeader> setResponseHeaders;
  List<String> removeResponseHeaders;
  int? responseStatus;
  String responseBody;
  String responseBodyBase64;
  bool pauseRequest;
  bool pauseResponse;

  Map<String, dynamic> toJson() => {
    if (id.isNotEmpty) 'id': id,
    'name': name.isEmpty ? 'Untitled rule' : name,
    'enabled': enabled,
    if (host.isNotEmpty) 'host': host,
    if (method.isNotEmpty) 'method': method,
    if (pathContains.isNotEmpty) 'path_contains': pathContains,
    if (delayMs > 0) 'delay_ms': delayMs,
    if (setRequestHeaders.isNotEmpty)
      'set_request_headers': [
        for (final header in setRequestHeaders) header.toJson(),
      ],
    if (removeRequestHeaders.isNotEmpty)
      'remove_request_headers': removeRequestHeaders,
    if (redirect.isNotEmpty) 'redirect': redirect,
    if (mock != null) 'mock': mock!.toJson(),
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
  };

  static CaptureRule fromJson(Map<String, dynamic> json) => CaptureRule(
    id: json['id'] as String? ?? '',
    name: json['name'] as String? ?? '',
    enabled: json['enabled'] as bool? ?? true,
    host: json['host'] as String? ?? '',
    method: json['method'] as String? ?? '',
    pathContains: json['path_contains'] as String? ?? '',
    delayMs: (json['delay_ms'] as num?)?.toInt() ?? 0,
    setRequestHeaders: headersFromJson(json['set_request_headers']),
    removeRequestHeaders: namesFromJson(json['remove_request_headers']),
    redirect: json['redirect'] as String? ?? '',
    mock: json['mock'] == null
        ? null
        : RuleMock.fromJson(Map<String, dynamic>.from(json['mock'] as Map)),
    setResponseHeaders: headersFromJson(json['set_response_headers']),
    removeResponseHeaders: namesFromJson(json['remove_response_headers']),
    responseStatus: (json['response_status'] as num?)?.toInt(),
    responseBody: json['response_body'] as String? ?? '',
    responseBodyBase64: json['response_body_base64'] as String? ?? '',
    pauseRequest: json['pause_request'] as bool? ?? false,
    pauseResponse: json['pause_response'] as bool? ?? false,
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
