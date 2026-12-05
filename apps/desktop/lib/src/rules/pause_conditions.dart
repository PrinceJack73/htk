/// Desktop-side breakpoint condition evaluation.
///
/// The daemon has no condition support, so it pauses first and the desktop
/// decides whether this exchange should stay paused. Conditions are simple and
/// intentionally not an expression language:
///
/// * Header names match exactly (case-insensitive); a header value is a
///   case-insensitive substring, and an empty value only requires presence.
/// * Body and URL conditions are case-insensitive substrings.
/// * Status bounds are inclusive and only apply to response pauses.
/// * Request conditions only apply to request pauses, and response conditions
///   only to response pauses. URL conditions apply to both.
library;

import 'dart:convert';

import '../proto/htk.pb.dart';
import 'rules_model.dart';

/// Outcome of evaluating a rule's conditions against one paused exchange.
class PauseConditionResult {
  const PauseConditionResult({
    required this.hasConditions,
    required this.matches,
    required this.reason,
  });

  /// False when the rule has no conditions for this pause direction, in which
  /// case the pause must be kept (normal breakpoint behaviour).
  final bool hasConditions;

  /// True when every applicable condition matched.
  final bool matches;

  /// Short human-readable explanation, useful for tests and diagnostics.
  final String reason;

  bool get shouldAutoResume => hasConditions && !matches;
}

bool isResponsePause(PausedRequest request) =>
    request.direction == PauseDirection.PAUSE_DIRECTION_RESPONSE;

/// Evaluate [rule]'s pause conditions against [request].
PauseConditionResult evaluatePauseConditions(
  CaptureRule rule,
  PausedRequest request,
) {
  final response = isResponsePause(request);
  final conditions = rule.effectivePauseConditions;
  if (!conditions.hasConditionsFor(response: response)) {
    return const PauseConditionResult(
      hasConditions: false,
      matches: true,
      reason: 'no conditions for this pause direction',
    );
  }

  final url = conditions.urlContains.trim();
  if (url.isNotEmpty && !_contains(request.url, url)) {
    return PauseConditionResult(
      hasConditions: true,
      matches: false,
      reason: 'URL does not contain "$url"',
    );
  }

  final headers = request.headers;
  final body = _bodyText(request.body);

  if (response) {
    for (final condition in conditions.responseHeaders) {
      if (!_headerMatches(condition, headers)) {
        return PauseConditionResult(
          hasConditions: true,
          matches: false,
          reason: 'response header ${condition.name} did not match',
        );
      }
    }
    final bodyContains = conditions.responseBodyContains.trim();
    if (bodyContains.isNotEmpty && !_contains(body, bodyContains)) {
      return PauseConditionResult(
        hasConditions: true,
        matches: false,
        reason: 'response body does not contain "$bodyContains"',
      );
    }
    final status = request.status;
    final min = conditions.statusMin;
    final max = conditions.statusMax;
    if ((min != null || max != null) &&
        (status < (min ?? 100) || status > (max ?? 599))) {
      return PauseConditionResult(
        hasConditions: true,
        matches: false,
        reason: 'status $status is outside ${min ?? 100}..${max ?? 599}',
      );
    }
  } else {
    for (final condition in conditions.requestHeaders) {
      if (!_headerMatches(condition, headers)) {
        return PauseConditionResult(
          hasConditions: true,
          matches: false,
          reason: 'request header ${condition.name} did not match',
        );
      }
    }
    final bodyContains = conditions.requestBodyContains.trim();
    if (bodyContains.isNotEmpty && !_contains(body, bodyContains)) {
      return PauseConditionResult(
        hasConditions: true,
        matches: false,
        reason: 'request body does not contain "$bodyContains"',
      );
    }
  }

  return const PauseConditionResult(
    hasConditions: true,
    matches: true,
    reason: 'all conditions matched',
  );
}

bool _contains(String value, String needle) =>
    value.toLowerCase().contains(needle.toLowerCase());

bool _headerMatches(RuleHeader condition, Iterable<Header> headers) {
  final name = condition.name.trim().toLowerCase();
  if (name.isEmpty) return true;
  final expected = condition.value.trim().toLowerCase();
  for (final header in headers) {
    if (header.name.toLowerCase() != name) continue;
    if (expected.isEmpty || header.value.toLowerCase().contains(expected)) {
      return true;
    }
  }
  return false;
}

String _bodyText(List<int> bytes) {
  if (bytes.isEmpty) return '';
  return utf8.decode(bytes, allowMalformed: true);
}
