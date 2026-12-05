import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';
import 'package:htk_desktop/src/rules/pause_conditions.dart';
import 'package:htk_desktop/src/rules/rules_model.dart';

PausedRequest _pause({
  bool response = false,
  String url = 'https://api.test/items',
  List<Header> headers = const [],
  String body = '',
  int status = 0,
}) => PausedRequest(
  id: 'p1',
  method: 'POST',
  url: url,
  headers: headers,
  body: utf8.encode(body),
  ruleName: 'rule',
  direction: response
      ? PauseDirection.PAUSE_DIRECTION_RESPONSE
      : PauseDirection.PAUSE_DIRECTION_REQUEST,
  status: status,
);

void main() {
  test('a rule without conditions never auto-resumes', () {
    final result = evaluatePauseConditions(
      CaptureRule(name: 'rule', pauseRequest: true),
      _pause(),
    );
    expect(result.hasConditions, isFalse);
    expect(result.matches, isTrue);
    expect(result.shouldAutoResume, isFalse);
  });

  test('empty conditions for this direction do not auto-resume', () {
    final result = evaluatePauseConditions(
      CaptureRule(
        name: 'rule',
        pauseResponse: true,
        pauseConditions: PauseConditions(
          requestHeaders: const [RuleHeader('x-request', '1')],
        ),
      ),
      _pause(response: true, status: 500),
    );
    expect(result.hasConditions, isFalse);
    expect(result.shouldAutoResume, isFalse);
  });

  test('request header conditions are exact names with contains values', () {
    final rule = CaptureRule(
      name: 'rule',
      pauseRequest: true,
      pauseConditions: PauseConditions(
        requestHeaders: const [
          RuleHeader('X-Debug', 'YES'),
          RuleHeader('x-trace', ''),
        ],
      ),
    );
    final match = evaluatePauseConditions(
      rule,
      _pause(
        headers: [
          Header(name: 'x-debug', value: 'yes please'),
          Header(name: 'X-Trace', value: 'anything'),
        ],
      ),
    );
    expect(match.hasConditions, isTrue);
    expect(match.matches, isTrue);
    expect(match.shouldAutoResume, isFalse);

    final missing = evaluatePauseConditions(
      rule,
      _pause(
        headers: [
          Header(name: 'x-debug', value: 'yes please'),
          Header(name: 'x-other', value: '1'),
        ],
      ),
    );
    expect(missing.matches, isFalse);
    expect(missing.shouldAutoResume, isTrue);
    expect(missing.reason, contains('x-trace'));
  });

  test('request body contains is case-insensitive', () {
    final rule = CaptureRule(
      name: 'rule',
      pauseRequest: true,
      pauseConditions: PauseConditions(requestBodyContains: 'ADMIN'),
    );
    expect(
      evaluatePauseConditions(rule, _pause(body: 'POST /admin/users')).matches,
      isTrue,
    );
    expect(
      evaluatePauseConditions(
        rule,
        _pause(body: 'POST /public/users'),
      ).shouldAutoResume,
      isTrue,
    );
  });

  test('response conditions check headers, body and inclusive status', () {
    final rule = CaptureRule(
      name: 'rule',
      pauseResponse: true,
      pauseConditions: PauseConditions(
        responseHeaders: const [RuleHeader('content-type', 'json')],
        responseBodyContains: 'error',
        statusMin: 500,
        statusMax: 503,
      ),
    );
    final match = evaluatePauseConditions(
      rule,
      _pause(
        response: true,
        status: 503,
        headers: [Header(name: 'content-type', value: 'application/json')],
        body: '{"error":"boom"}',
      ),
    );
    expect(match.matches, isTrue);

    final low = evaluatePauseConditions(
      rule,
      _pause(
        response: true,
        status: 404,
        headers: [Header(name: 'content-type', value: 'application/json')],
        body: '{"error":"missing"}',
      ),
    );
    expect(low.shouldAutoResume, isTrue);
    expect(low.reason, contains('404'));

    final wrongBody = evaluatePauseConditions(
      rule,
      _pause(
        response: true,
        status: 500,
        headers: [Header(name: 'content-type', value: 'application/json')],
        body: '{"ok":true}',
      ),
    );
    expect(wrongBody.shouldAutoResume, isTrue);
    expect(wrongBody.reason, contains('response body'));
  });

  test('request conditions are ignored for response pauses', () {
    final rule = CaptureRule(
      name: 'rule',
      pauseRequest: true,
      pauseResponse: true,
      pauseConditions: PauseConditions(
        requestHeaders: const [RuleHeader('x-never', '1')],
        responseHeaders: const [RuleHeader('x-response', 'ok')],
      ),
    );
    final request = evaluatePauseConditions(
      rule,
      _pause(
        headers: [Header(name: 'x-never', value: '1')],
      ),
    );
    expect(request.matches, isTrue);

    final response = evaluatePauseConditions(
      rule,
      _pause(
        response: true,
        status: 200,
        headers: [Header(name: 'x-response', value: 'nope')],
      ),
    );
    expect(response.shouldAutoResume, isTrue);
    expect(response.reason, contains('x-response'));
  });

  test('URL conditions apply to both directions', () {
    final rule = CaptureRule(
      name: 'rule',
      pauseRequest: true,
      pauseResponse: true,
      pauseConditions: PauseConditions(urlContains: '/ADMIN/'),
    );
    expect(
      evaluatePauseConditions(
        rule,
        _pause(url: 'https://api.test/admin/users'),
      ).matches,
      isTrue,
    );
    expect(
      evaluatePauseConditions(
        rule,
        _pause(response: true, status: 200, url: 'https://api.test/public'),
      ).shouldAutoResume,
      isTrue,
    );
  });
}
