import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/rules/rules_model.dart';

void main() {
  test('rules round-trip through the daemon JSON document', () {
    final rules = [
      CaptureRule(
        name: 'Block ads',
        host: '*.ads.test',
        method: 'GET',
        pathContains: '/banner',
        delayMs: 250,
        setRequestHeaders: const [RuleHeader('X-Debug', '1')],
        removeRequestHeaders: const ['cookie'],
        setResponseHeaders: const [RuleHeader('X-Rule', 'yes')],
        removeResponseHeaders: const ['content-type'],
        responseStatus: 201,
        responseBody: 'rewritten',
        responseBodyBase64: 'AAEC/w==',
        pauseRequest: true,
        pauseResponse: true,
        mock: RuleMock(status: 403, body: 'no'),
      ),
    ];

    final encoded = encodeRules(rules);
    final parsed = parseRules(encoded).single;
    expect(parsed.name, 'Block ads');
    expect(parsed.host, '*.ads.test');
    expect(parsed.method, 'GET');
    expect(parsed.pathContains, '/banner');
    expect(parsed.delayMs, 250);
    expect(parsed.setRequestHeaders.single.name, 'X-Debug');
    expect(parsed.removeRequestHeaders, ['cookie']);
    expect(parsed.setResponseHeaders.single.value, 'yes');
    expect(parsed.removeResponseHeaders, ['content-type']);
    expect(parsed.responseStatus, 201);
    expect(parsed.responseBody, 'rewritten');
    expect(parsed.responseBodyBase64, 'AAEC/w==');
    expect(parsed.pauseRequest, isTrue);
    expect(parsed.pauseResponse, isTrue);
    expect(parsed.mock?.status, 403);
    expect(parsed.mock?.body, 'no');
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
