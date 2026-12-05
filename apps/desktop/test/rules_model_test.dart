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
        pauseConditions: PauseConditions(
          requestHeaders: const [RuleHeader('x-debug', 'yes')],
          requestBodyContains: 'needle',
          responseHeaders: const [RuleHeader('content-type', 'json')],
          responseBodyContains: 'error',
          statusMin: 500,
          statusMax: 599,
          urlContains: '/admin',
        ),
        mock: RuleMock(status: 403, body: 'no'),
        mockSequence: [
          RuleMock(
            status: 201,
            headers: const [RuleHeader('x-step', '1')],
            body: 'one',
          ),
          RuleMock(status: 202, body: 'two'),
        ],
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
    final conditions = parsed.effectivePauseConditions;
    expect(
      conditions.requestHeaders.single,
      const RuleHeader('x-debug', 'yes'),
    );
    expect(conditions.requestBodyContains, 'needle');
    expect(conditions.responseHeaders.single.value, 'json');
    expect(conditions.responseBodyContains, 'error');
    expect(conditions.statusMin, 500);
    expect(conditions.statusMax, 599);
    expect(conditions.urlContains, '/admin');
    expect(parsed.mock?.status, 403);
    expect(parsed.mock?.body, 'no');
    expect(parsed.mockSequence, hasLength(2));
    expect(parsed.mockSequence.first.status, 201);
    expect(parsed.mockSequence.first.body, 'one');
    expect(parsed.mockSequence.first.headers.single.value, '1');
    expect(parsed.mockSequence.last.status, 202);
    expect(parsed.hasMock, isTrue);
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

  test('mock sequences use the daemon wire key and omit when empty', () {
    final encoded = encodeRules([
      CaptureRule(
        name: 'sequence',
        mock: RuleMock(status: 500, body: 'fallback'),
        mockSequence: [
          RuleMock(
            status: 201,
            headers: const [RuleHeader('x-step', 'one')],
            body: 'first',
          ),
          RuleMock(status: 202, body: 'second'),
        ],
      ),
    ]);
    expect(encoded, contains('"mock_sequence"'));
    final parsed = parseRules(encoded).single;
    expect(parsed.mock?.status, 500);
    expect(parsed.mockSequence.map((mock) => mock.status), [201, 202]);
    expect(
      parsed.mockSequence.first.headers.single,
      const RuleHeader('x-step', 'one'),
    );
    expect(parsed.copy().mockSequence.map((mock) => mock.body), [
      'first',
      'second',
    ]);

    final empty = encodeRules([CaptureRule(name: 'single')]);
    expect(empty, isNot(contains('mock_sequence')));
    expect(parseRules(empty).single.mockSequence, isEmpty);
    expect(parseRules(empty).single.hasMock, isFalse);
  });

  test('mock sequence parsing tolerates malformed entries', () {
    final parsed = parseRules(
      '{"rules":[{"name":"mixed","mock_sequence":['
      '{"status":201,"body":"ok"},'
      '"not a response",'
      '{"body":"defaults"}'
      ']}]}',
    ).single;
    expect(parsed.mockSequence, hasLength(2));
    expect(parsed.mockSequence.first.status, 201);
    expect(parsed.mockSequence.last.status, 200);
    expect(parsed.mockSequence.last.body, 'defaults');
  });

  test('omits empty new fields and normalises websocket frames', () {
    final json = encodeRules([CaptureRule(name: 'empty')]);
    expect(json, isNot(contains('host_regex')));
    expect(json, isNot(contains('path_regex')));
    expect(json, isNot(contains('request_body')));
    expect(json, isNot(contains('mock_websocket')));
    expect(json, isNot(contains('pause_conditions')));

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
        mockSequence: [RuleMock(status: 99), RuleMock(status: 200)],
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
      'mock sequence response 1 status 99',
      'WebSocket frame 1',
    ]) {
      expect(
        problems.any((problem) => problem.contains(fragment)),
        isTrue,
        reason: 'expected a problem mentioning $fragment in $problems',
      );
    }
  });

  test('pause condition status ranges are validated', () {
    final outOfRange = validateRule(
      CaptureRule(
        pauseResponse: true,
        pauseConditions: PauseConditions(statusMin: 99, statusMax: 700),
      ),
    );
    expect(outOfRange, contains('pause status min 99 is outside 100..599'));
    expect(outOfRange, contains('pause status max 700 is outside 100..599'));

    final reversed = validateRule(
      CaptureRule(
        pauseResponse: true,
        pauseConditions: PauseConditions(statusMin: 500, statusMax: 400),
      ),
    );
    expect(reversed, contains('pause status range 500..400 is reversed'));

    expect(
      validateRule(
        CaptureRule(
          pauseResponse: true,
          pauseConditions: PauseConditions(statusMin: 500, statusMax: 599),
        ),
      ),
      isEmpty,
    );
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

    final badSequence = parseRulesDocument(
      '{"rules":[{"mock_sequence":[{"status":42}]}]}',
    );
    expect(badSequence.ok, isFalse);
    expect(badSequence.problems.single, contains('mock sequence response 1'));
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
      (jsonDecode(encoded)['rules'] as List).map(
        (rule) => (rule as Map)['name'],
      ),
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
