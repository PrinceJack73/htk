/// Persistent mock responses created from captured exchanges.
///
/// Mocks are stored separately from the daemon rules document so the app can
/// manage/toggle them. Applying a set of mocks merges generated rules (ids
/// prefixed `mock:`) into the existing rules, leaving hand-written rules
/// untouched.
library;

import 'dart:convert';
import 'dart:io';

import 'rules_model.dart';

const String mockRulePrefix = 'mock:';

class MockEntry {
  MockEntry({
    required this.id,
    required this.name,
    required this.method,
    required this.host,
    required this.path,
    this.status = 200,
    this.headers = const [],
    this.body = '',
    this.delayMs = 0,
    this.enabled = true,
  });

  final String id;
  final String name;
  final String method;
  final String host;
  final String path;
  final int status;
  final List<RuleHeader> headers;
  final String body;
  final int delayMs;
  final bool enabled;

  MockEntry copyWith({bool? enabled}) => MockEntry(
    id: id,
    name: name,
    method: method,
    host: host,
    path: path,
    status: status,
    headers: headers,
    body: body,
    delayMs: delayMs,
    enabled: enabled ?? this.enabled,
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'method': method,
    'host': host,
    'path': path,
    'status': status,
    'headers': [for (final header in headers) header.toJson()],
    'body': body,
    if (delayMs > 0) 'delay_ms': delayMs,
    'enabled': enabled,
  };

  static MockEntry fromJson(Map<String, dynamic> json) => MockEntry(
    id: json['id'] as String? ?? '',
    name: json['name'] as String? ?? '',
    method: (json['method'] as String? ?? 'GET').toUpperCase(),
    host: json['host'] as String? ?? '',
    path: json['path'] as String? ?? '/',
    status: (json['status'] as num?)?.toInt() ?? 200,
    headers: [
      for (final header in (json['headers'] as List? ?? const []))
        RuleHeader.fromJson(Map<String, dynamic>.from(header as Map)),
    ],
    body: json['body'] as String? ?? '',
    delayMs: (json['delay_ms'] as num?)?.toInt() ?? 0,
    enabled: json['enabled'] as bool? ?? true,
  );

  /// Generated daemon rule. Path templates are escaped and match an optional
  /// query string; the mock body/status/headers are the response.
  CaptureRule toRule() {
    final pathOnly = path.split('?').first;
    return CaptureRule(
      id: '$mockRulePrefix$id',
      name: name.isEmpty ? 'Mock $method $host$path' : name,
      enabled: enabled,
      host: host,
      method: method.toUpperCase(),
      pathRegex:
          '^${RegExp.escape(pathOnly.isEmpty ? '/' : pathOnly)}'
          r'(\?.*)?$',
      delayMs: delayMs,
      mock: RuleMock(
        status: status <= 0 ? 200 : status,
        headers: headers,
        body: body,
      ),
    );
  }
}

/// Merge generated mock rules into [existing]. Hand-written rules are kept;
/// previous `mock:` rules are replaced by the current library.
List<CaptureRule> applyMocksToRules(
  List<CaptureRule> existing,
  List<MockEntry> mocks,
) => [
  for (final rule in existing)
    if (!rule.id.startsWith(mockRulePrefix)) rule,
  for (final mock in mocks)
    if (mock.enabled) mock.toRule(),
];

/// `~/.htk/mocks.json` by default; tests inject a temp path.
String defaultMocksPath({String? home}) {
  final resolved =
      home ??
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'];
  if (resolved == null || resolved.isEmpty) {
    return '${Directory.systemTemp.path}${Platform.pathSeparator}mocks.json';
  }
  return '$resolved${Platform.pathSeparator}.htk'
      '${Platform.pathSeparator}mocks.json';
}

class MockStore {
  MockStore({String? path}) : path = path ?? defaultMocksPath();

  final String path;

  Future<List<MockEntry>> load() async {
    final file = File(path);
    if (!await file.exists()) return const [];
    try {
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! Map) return const [];
      return [
        for (final entry in (decoded['mocks'] as List? ?? const []))
          MockEntry.fromJson(Map<String, dynamic>.from(entry as Map)),
      ];
    } on Object {
      return const [];
    }
  }

  Future<void> save(List<MockEntry> mocks) async {
    final file = File(path);
    await file.parent.create(recursive: true);
    await file.writeAsString(
      const JsonEncoder.withIndent('  ').convert({
        'mocks': [for (final mock in mocks) mock.toJson()],
      }),
      flush: true,
    );
  }
}

/// Build a mock from a captured response. Hop-by-hop framing headers are
/// omitted so the daemon can frame the replacement body itself.
MockEntry mockFromCapture({
  required String id,
  required String method,
  required String host,
  required String path,
  required int status,
  required Map<String, String> responseHeaders,
  required String body,
  int delayMs = 0,
}) {
  const skipped = {
    'content-length',
    'transfer-encoding',
    'connection',
    'keep-alive',
  };
  final headers = [
    for (final entry in responseHeaders.entries)
      if (!skipped.contains(entry.key.toLowerCase()))
        RuleHeader(entry.key, entry.value),
  ];
  return MockEntry(
    id: id,
    name: 'Mock $method $host$path',
    method: method.toUpperCase(),
    host: host,
    path: path,
    status: status <= 0 ? 200 : status,
    headers: headers,
    body: body,
    delayMs: delayMs,
    enabled: true,
  );
}
