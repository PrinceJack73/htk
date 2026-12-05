/// Match semantics shared by the rules editor's tester and the daemon.
///
/// The daemon evaluates enabled rules in file order: host exact / `*.suffix` /
/// `*`, optional host and path regexes, method (case-insensitive) and
/// `path_contains`. The first matching mock answers the request, so later
/// rules still match but no longer apply.
library;

import 'rules_model.dart';

/// Exact host, `*.suffix` (which also matches the apex) or `*`.
bool hostMatches(String host, String pattern) {
  final lowerHost = host.toLowerCase();
  final lowerPattern = pattern.toLowerCase();
  if (lowerPattern == '*') return true;
  if (lowerPattern.startsWith('*.')) {
    final suffix = lowerPattern.substring(2);
    return lowerHost == suffix || lowerHost.endsWith('.$suffix');
  }
  return lowerHost == lowerPattern;
}

RegExp? _compile(String pattern) {
  if (pattern.isEmpty) return null;
  try {
    return RegExp(pattern);
  } on FormatException {
    return null;
  }
}

/// True when [rule] applies to this request.
///
/// An invalid regex never matches (the daemon rejects such files, and the
/// editor surfaces [ruleMatchProblems] before saving).
bool ruleMatches(
  CaptureRule rule, {
  required String method,
  required String host,
  required String path,
}) {
  if (!rule.enabled) return false;
  if (rule.host.isNotEmpty && !hostMatches(host, rule.host)) return false;
  if (rule.hostRegex.isNotEmpty) {
    final pattern = _compile(rule.hostRegex);
    if (pattern == null || !pattern.hasMatch(host)) return false;
  }
  if (rule.method.isNotEmpty &&
      rule.method.toLowerCase() != method.toLowerCase()) {
    return false;
  }
  if (rule.pathContains.isNotEmpty && !path.contains(rule.pathContains)) {
    return false;
  }
  if (rule.pathRegex.isNotEmpty) {
    final pattern = _compile(rule.pathRegex);
    if (pattern == null || !pattern.hasMatch(path)) return false;
  }
  return true;
}

/// Regex problems that would make [rule] unusable, for the tester's warning.
List<String> ruleMatchProblems(CaptureRule rule) {
  final problems = <String>[];
  final host = rulesPatternProblem(rule.hostRegex);
  if (host != null) problems.add('host $host');
  final path = rulesPatternProblem(rule.pathRegex);
  if (path != null) problems.add('path $path');
  return problems;
}

/// Host/path regex problem prefixed for display.
String? rulesPatternProblem(String pattern) {
  final problem = regexProblem(pattern);
  return problem == null ? null : 'invalid regex: $problem';
}

/// One matching rule with its evaluation outcome.
class RuleMatch {
  const RuleMatch({
    required this.position,
    required this.rule,
    required this.actions,
    required this.applies,
    required this.stopsHere,
  });

  /// 1-based position in the saved rules array.
  final int position;
  final CaptureRule rule;
  final String actions;

  /// False once an earlier mock has answered the request.
  final bool applies;

  /// This rule is the first matching mock, so nothing after it applies.
  final bool stopsHere;

  String get status => stopsHere
      ? 'stops here'
      : applies
      ? 'applies'
      : 'after mock';
}

/// Every rule that matches [method]/[host]/[path], in saved order.
List<RuleMatch> matchRules(
  List<CaptureRule> rules, {
  required String method,
  required String host,
  required String path,
}) {
  final matches = <RuleMatch>[];
  var stopped = false;
  for (var index = 0; index < rules.length; index++) {
    final rule = rules[index];
    if (!ruleMatches(rule, method: method, host: host, path: path)) continue;
    final applies = !stopped;
    final stopsHere = applies && rule.hasMock;
    matches.add(
      RuleMatch(
        position: index + 1,
        rule: rule,
        actions: ruleActionSummary(rule),
        applies: applies,
        stopsHere: stopsHere,
      ),
    );
    if (stopsHere) stopped = true;
  }
  return matches;
}

/// Compact description of everything a rule does, for the tester and list.
String ruleActionSummary(CaptureRule rule) {
  final requestHeaders = rule.setRequestHeaders.length;
  final removedRequestHeaders = rule.removeRequestHeaders.length;
  final responseHeaders = rule.setResponseHeaders.length;
  final removedResponseHeaders = rule.removeResponseHeaders.length;
  final frames = rule.webSocketMock?.frames.length ?? 0;
  final parts = <String>[
    if (requestHeaders > 0)
      'set $requestHeaders request header${requestHeaders == 1 ? '' : 's'}',
    if (removedRequestHeaders > 0)
      'remove $removedRequestHeaders request '
          'header${removedRequestHeaders == 1 ? '' : 's'}',
    if (rule.requestBodyBase64.isNotEmpty)
      'request body (base64)'
    else if (rule.requestBody.isNotEmpty)
      'request body (text)',
    if (rule.redirect.isNotEmpty) 'redirect',
    if (rule.mockSequence.isNotEmpty)
      'mock sequence (${rule.mockSequence.length} '
          'response${rule.mockSequence.length == 1 ? '' : 's'})'
    else if (rule.mock != null)
      'mock ${rule.mock!.status}',
    if (rule.webSocketMock != null)
      'WebSocket mock ($frames frame${frames == 1 ? '' : 's'})',
    if (rule.pauseRequest)
      rule.effectivePauseConditions.hasConditionsFor(response: false)
          ? 'pause request (conditional)'
          : 'pause request',
    if (rule.delayMs > 0) 'delay ${rule.delayMs} ms',
    if (responseHeaders > 0)
      'set $responseHeaders response header${responseHeaders == 1 ? '' : 's'}',
    if (removedResponseHeaders > 0)
      'remove $removedResponseHeaders response '
          'header${removedResponseHeaders == 1 ? '' : 's'}',
    if (rule.responseStatus != null) 'status ${rule.responseStatus}',
    if (rule.responseBodyBase64.isNotEmpty)
      'response body (base64)'
    else if (rule.responseBody.isNotEmpty)
      'response body (text)',
    if (rule.pauseResponse)
      rule.effectivePauseConditions.hasConditionsFor(response: true)
          ? 'pause response (conditional)'
          : 'pause response',
  ];
  return parts.isEmpty ? 'no actions' : parts.join(' · ');
}
