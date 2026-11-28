import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/rules/rules_model.dart';

void main() {
  test('rules round-trip through the daemon JSON document', () {
    final rules = [
      CaptureRule(
        name: 'Block ads',
        host: '*.ads.test',
        hostRegex: r'^ads\d*\.test$',
        method: 'GET',
        pathContains: '/banner',
        pathRegex: r'^/banner/\d+$',
        delayMs: 250,
        setRequestHeaders: const [RuleHeader('X-Debug', '1')],
        removeRequestHeaders: const ['cookie'],
        requestBody: 'request text',
        requestBodyBase64: 'cmVxdWVzdA==',
        setResponseHeaders: const [RuleHeader('X-Rule', 'yes')],
        removeResponseHeaders: const ['content-type'],
        responseStatus: 201,
        responseBody: 'rewritten',
        responseBodyBase64: 'AAEC/w==',
        pauseRequest: true,
        pauseResponse: true,
        mock: RuleMock(status: 403, body: 'no'),
        webSocketMock: RuleWebSocketMock(
          subprotocol: 'graphql-ws',
          frames: [
            RuleWebSocketFrame(text: 'hello'),
            RuleWebSocketFrame(binaryBase64: 'AAEC/w=='),
          ],
          closeAfter: true,
        ),
      ),
    ];

    final encoded = encodeRules(rules);
    final parsed = parseRules(encoded).single;
    expect(parsed.name, 'Block ads');
    expect(parsed.host, '*.ads.test');
    expect(parsed.hostRegex, r'^ads\d*\.test$');
    expect(parsed.method, 'GET');
    expect(parsed.pathContains, '/banner');
    expect(parsed.pathRegex, r'^/banner/\d+$');
    expect(parsed.delayMs, 250);
    expect(parsed.setRequestHeaders.single.name, 'X-Debug');
    expect(parsed.removeRequestHeaders, ['cookie']);
    expect(parsed.requestBody, 'request text');
    expect(parsed.requestBodyBase64, 'cmVxdWVzdA==');
    expect(parsed.setResponseHeaders.single.value, 'yes');
    expect(parsed.removeResponseHeaders, ['content-type']);
    expect(parsed.responseStatus, 201);
    expect(parsed.responseBody, 'rewritten');
    expect(parsed.responseBodyBase64, 'AAEC/w==');
    expect(parsed.pauseRequest, isTrue);
    expect(parsed.pauseResponse, isTrue);
    expect(parsed.mock?.status, 403);
    expect(parsed.mock?.body, 'no');
    expect(parsed.webSocketMock?.subprotocol, 'graphql-ws');
    expect(parsed.webSocketMock?.closeAfter, isTrue);
    expect(parsed.webSocketMock?.frames, hasLength(2));
    expect(parsed.webSocketMock!.frames.first.toJson(), {'text': 'hello'});
    expect(parsed.webSocketMock!.frames.last.toJson(), {
      'binary_base64': 'AAEC/w==',
    });
  });

  test('new fields use the daemon wire keys', () {
    final json = encodeRules([
      CaptureRule(
        name: 'wire',
        hostRegex: '^api',
        pathRegex: r'/items$',
        requestBody: 'text',
        requestBodyBase64: 'dGV4dA==',
        webSocketMock: RuleWebSocketMock(
          frames: [RuleWebSocketFrame(text: 'frame')],
        ),
      ),
    ]);
    expect(json, contains('"host_regex": "^api"'));
    expect(json, contains('"path_regex": "/items\$"'));
    expect(json, contains('"request_body": "text"'));
    expect(json, contains('"request_body_base64": "dGV4dA=="'));
    expect(json, contains('"mock_websocket"'));
    expect(json, contains('"frames"'));
    expect(json, contains('"close_after": false'));
  });

  test('omits empty new fields and normalises websocket frames', () {
    final json = encodeRules([CaptureRule(name: 'empty')]);
    expect(json, isNot(contains('host_regex')));
    expect(json, isNot(contains('path_regex')));
    expect(json, isNot(contains('request_body')));
    expect(json, isNot(contains('mock_websocket')));

    final both = RuleWebSocketFrame.fromJson({
      'text': 'ignored',
      'binary_base64': 'AAEC',
    });
    expect(both.binary, isTrue);
    expect(both.toJson(), {'binary_base64': 'AAEC'});
    expect(RuleWebSocketFrame.fromJson(const {}).text, '');
  });

  test('base64 decoding accepts standard input and rejects the rest', () {
    expect(decodeStandardBase64('AAEC/w=='), [0, 1, 2, 255]);
    // Unpadded and whitespace-wrapped input is accepted.
    expect(decodeStandardBase64('AAEC'), [0, 1, 2]);
    expect(decodeStandardBase64('AAEC\n/w=='), [0, 1, 2, 255]);
    expect(decodeStandardBase64(''), isEmpty);
    expect(base64Problem('AAEC/w=='), isNull);
    expect(base64Problem('AA EC/w=='), isNull);

    expect(base64Problem('not base64!'), isNotNull);
    // URL-safe input is not part of the daemon contract.
    expect(base64Problem('AA-_'), isNotNull);
    expect(base64Problem('A'), isNotNull);
    expect(bodyPairProblem('text', 'AAEC'), isNull);
    expect(bodyPairProblem('text', 'bad!'), contains('base64 body'));
  });

  test('regex and rule validation reject broken patterns and bodies', () {
    expect(regexProblem(''), isNull);
    expect(regexProblem(r'^api\.example\.com$'), isNull);
    expect(regexProblem('('), isNotNull);

    final problems = validateRule(
      CaptureRule(
        hostRegex: '(',
        pathRegex: '[',
        requestBodyBase64: 'not base64!',
        responseBodyBase64: 'AA-_',
        delayMs: -1,
        redirect: 'ftp://example.com',
        responseStatus: 99,
        mock: RuleMock(status: 600),
        webSocketMock: RuleWebSocketMock(
          frames: [RuleWebSocketFrame(binaryBase64: '!')],
        ),
      ),
    );
    expect(problems, contains('delay must not be negative'));
    for (final fragment in [
      'host regex',
      'path regex',
      'request base64 body',
      'response base64 body',
      'redirect',
      'response status 99',
      'mock status 600',
      'WebSocket frame 1',
    ]) {
      expect(
        problems.any((problem) => problem.contains(fragment)),
        isTrue,
        reason: 'expected a problem mentioning $fragment in $problems',
      );
    }
  });

  test('parseRulesDocument reports problems instead of throwing', () {
    final empty = parseRulesDocument('   ');
    expect(empty.ok, isTrue);
    expect(empty.rules, isEmpty);

    final valid = parseRulesDocument(
      '{"rules":[{"name":"a","host_regex":"^a\$","request_body":"ok"}]}',
    );
    expect(valid.ok, isTrue);
    expect(valid.rules.single.hostRegex, '^a\$');
    expect(valid.rules.single.requestBody, 'ok');

    final malformed = parseRulesDocument('{');
    expect(malformed.ok, isFalse);
    expect(malformed.problems.single, startsWith('Invalid JSON'));

    final badRules = parseRulesDocument('{"rules":{}}');
    expect(badRules.ok, isFalse);
    expect(badRules.problems.single, contains('"rules" must be an array'));

    final badRegex = parseRulesDocument(
      '{"rules":[{"name":"bad","host_regex":"("}]}',
    );
    expect(badRegex.ok, isFalse);
    expect(badRegex.problems.single, contains('host regex'));

    final badBase64 = parseRulesDocument(
      '{"rules":[{"request_body_base64":"not base64!"}]}',
    );
    expect(badBase64.ok, isFalse);
    expect(badBase64.problems.single, contains('base64'));

    final badFrame = parseRulesDocument(
      '{"rules":[{"mock_websocket":{"frames":[{"binary_base64":"!"}]}}]}',
    );
    expect(badFrame.ok, isFalse);
    expect(badFrame.problems.single, contains('WebSocket frame 1'));
  });

  test('rules document order is preserved through encode and parse', () {
    final encoded = encodeRules([
      CaptureRule(name: 'first'),
      CaptureRule(name: 'second'),
      CaptureRule(name: 'third'),
    ]);
    expect(parseRules(encoded).map((rule) => rule.name), [
      'first',
      'second',
      'third',
    ]);
    expect(
      (jsonDecode(encoded)['rules'] as List)
          .map((rule) => (rule as Map)['name']),
      ['first', 'second', 'third'],
    );
  });

  test('header and name blocks are parsed leniently', () {
    expect(parseHeaderBlock('X-A: 1\n\nbad line\n X-B : two '), const [
      RuleHeader('X-A', '1'),
      RuleHeader('X-B', 'two'),
    ]);
    expect(parseNameBlock('cookie\n\n accept \n'), ['cookie', 'accept']);
    expect(headerBlock(const [RuleHeader('A', '1')]), 'A: 1');
    expect(nameBlock(const ['a', 'b']), 'a\nb');
  });
}
