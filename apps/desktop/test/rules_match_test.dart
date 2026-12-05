import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/rules/rules_match.dart';
import 'package:htk_desktop/src/rules/rules_model.dart';

void main() {
  test('exact, wildcard and catch-all hosts', () {
    expect(hostMatches('api.example.com', 'api.example.com'), isTrue);
    expect(hostMatches('API.EXAMPLE.COM', 'api.example.com'), isTrue);
    expect(hostMatches('other.example.com', 'api.example.com'), isFalse);
    expect(hostMatches('api.example.com', '*.example.com'), isTrue);
    expect(hostMatches('deep.api.example.com', '*.example.com'), isTrue);
    // `*.suffix` also matches the apex, like the daemon.
    expect(hostMatches('example.com', '*.example.com'), isTrue);
    expect(hostMatches('example.com.evil', '*.example.com'), isFalse);
    expect(hostMatches('anything.test', '*'), isTrue);
    expect(hostMatches('anything.test', '*.test'), isTrue);
    expect(hostMatches('test', '*.test'), isTrue);
    expect(hostMatches('anything.test.evil', '*.test'), isFalse);
  });

  test('method, path contains and regexes combine', () {
    final rule = CaptureRule(
      host: '*.example.com',
      hostRegex: r'^api\.',
      method: 'get',
      pathContains: '/v1/',
      pathRegex: r'/items/\d+$',
    );
    expect(
      ruleMatches(
        rule,
        method: 'GET',
        host: 'api.example.com',
        path: '/v1/items/42',
      ),
      isTrue,
    );
    expect(
      ruleMatches(
        rule,
        method: 'POST',
        host: 'api.example.com',
        path: '/v1/items/42',
      ),
      isFalse,
    );
    expect(
      ruleMatches(
        rule,
        method: 'GET',
        host: 'web.example.com',
        path: '/v1/items/42',
      ),
      isFalse,
    );
    expect(
      ruleMatches(
        rule,
        method: 'GET',
        host: 'api.example.com',
        path: '/v1/items',
      ),
      isFalse,
    );
    expect(
      ruleMatches(
        rule,
        method: 'GET',
        host: 'api.example.com',
        path: '/v1/items/42?x=1',
      ),
      isFalse,
    );

    // Path contains is case-sensitive; method is not.
    expect(
      ruleMatches(
        CaptureRule(pathContains: '/Items'),
        method: 'GET',
        host: 'h',
        path: '/items',
      ),
      isFalse,
    );
    expect(
      ruleMatches(
        CaptureRule(method: 'PoSt'),
        method: 'post',
        host: 'h',
        path: '/',
      ),
      isTrue,
    );
  });

  test('disabled and invalid-regex rules never match', () {
    expect(
      ruleMatches(
        CaptureRule(enabled: false, host: '*'),
        method: 'GET',
        host: 'api.test',
        path: '/',
      ),
      isFalse,
    );
    final broken = CaptureRule(hostRegex: '(', pathRegex: '[');
    expect(
      ruleMatches(broken, method: 'GET', host: 'api.test', path: '/'),
      isFalse,
    );
    expect(ruleMatchProblems(broken), hasLength(2));
    expect(ruleMatchProblems(CaptureRule(hostRegex: '^api')), isEmpty);
  });

  test('matches are returned in saved order and the first mock wins', () {
    final rules = [
      CaptureRule(
        name: 'mock',
        host: '*.test',
        mock: RuleMock(status: 418, body: 'teapot'),
      ),
      CaptureRule(
        name: 'regex',
        hostRegex: '^api',
        setRequestHeaders: const [RuleHeader('x-rule', '1')],
      ),
      CaptureRule(name: 'post', method: 'POST'),
      CaptureRule(name: 'admin', pathContains: '/admin'),
    ];

    final matches = matchRules(
      rules,
      method: 'GET',
      host: 'api.test',
      path: '/v1/items',
    );
    expect(matches.map((match) => match.rule.name), ['mock', 'regex']);
    expect(matches.map((match) => match.position), [1, 2]);
    expect(matches.first.applies, isTrue);
    expect(matches.first.stopsHere, isTrue);
    expect(matches.first.status, 'stops here');
    expect(matches.last.applies, isFalse);
    expect(matches.last.stopsHere, isFalse);
    expect(matches.last.status, 'after mock');

    // The POST rule matches once the method agrees, in its original position.
    final post = matchRules(
      rules,
      method: 'post',
      host: 'api.test',
      path: '/admin',
    );
    expect(post.map((match) => match.rule.name), [
      'mock',
      'regex',
      'post',
      'admin',
    ]);
    expect(post.map((match) => match.position), [1, 2, 3, 4]);
  });

  test('a mock sequence stops later rules like a single mock', () {
    final rules = [
      CaptureRule(
        name: 'sequence',
        mockSequence: [
          RuleMock(status: 201, body: 'one'),
          RuleMock(status: 202, body: 'two'),
        ],
      ),
      CaptureRule(
        name: 'later',
        setRequestHeaders: const [RuleHeader('x', '1')],
      ),
    ];
    final matches = matchRules(
      rules,
      method: 'GET',
      host: 'api.test',
      path: '/',
    );
    expect(matches, hasLength(2));
    expect(matches.first.stopsHere, isTrue);
    expect(matches.first.status, 'stops here');
    expect(matches.last.status, 'after mock');
    expect(matches.first.actions, contains('mock sequence (2 responses)'));
  });

  test('action summaries cover request, websocket and response actions', () {
    final summary = ruleActionSummary(
      CaptureRule(
        setRequestHeaders: const [RuleHeader('a', '1')],
        removeRequestHeaders: const ['cookie'],
        requestBody: 'text',
        redirect: 'https://other.test',
        mock: RuleMock(status: 418),
        webSocketMock: RuleWebSocketMock(
          frames: [
            RuleWebSocketFrame(text: 'one'),
            RuleWebSocketFrame(binaryBase64: 'AAEC'),
          ],
        ),
        pauseRequest: true,
        delayMs: 250,
        setResponseHeaders: const [RuleHeader('b', '2')],
        removeResponseHeaders: const ['server'],
        responseStatus: 201,
        responseBodyBase64: 'AAEC',
        pauseResponse: true,
      ),
    );
    expect(summary, contains('set 1 request header'));
    expect(summary, contains('remove 1 request header'));
    expect(summary, contains('request body (text)'));
    expect(summary, contains('redirect'));
    expect(summary, contains('mock 418'));
    expect(summary, contains('WebSocket mock (2 frames)'));
    expect(summary, contains('pause request'));
    expect(summary, contains('delay 250 ms'));
    expect(summary, contains('set 1 response header'));
    expect(summary, contains('remove 1 response header'));
    expect(summary, contains('status 201'));
    expect(summary, contains('response body (base64)'));
    expect(summary, contains('pause response'));
    expect(ruleActionSummary(CaptureRule(name: 'noop')), 'no actions');
  });
}
