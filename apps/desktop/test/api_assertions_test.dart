import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_history.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/assertions.dart';

Uint8List _bytes(String value) => Uint8List.fromList(utf8.encode(value));

List<ApiKeyValue> _headers(Map<String, String> values) => [
  for (final entry in values.entries)
    ApiKeyValue(key: entry.key, value: entry.value),
];

List<ApiTestResult> _evaluate(
  List<ApiAssertion> assertions, {
  int status = 200,
  int durationMs = 10,
  List<ApiKeyValue> headers = const [],
  String? body,
  String? contentType,
  ApiAssertionLimits limits = const ApiAssertionLimits(),
}) => evaluateApiAssertions(
  assertions,
  status: status,
  durationMs: durationMs,
  headers: headers,
  body: body == null ? null : _bytes(body),
  contentType: contentType,
  limits: limits,
);

ApiTestResult _one(
  ApiAssertion assertion, {
  int status = 200,
  int durationMs = 10,
  List<ApiKeyValue> headers = const [],
  String? body,
  String? contentType,
  ApiAssertionLimits limits = const ApiAssertionLimits(),
}) => _evaluate(
  [assertion],
  status: status,
  durationMs: durationMs,
  headers: headers,
  body: body,
  contentType: contentType,
  limits: limits,
).single;

ApiAssertion _status(ApiAssertionOperator operator, String expected) =>
    ApiAssertion(
      type: ApiAssertionType.status,
      operator: operator,
      expected: expected,
    );

ApiAssertion _duration(ApiAssertionOperator operator, String expected) =>
    ApiAssertion(
      type: ApiAssertionType.duration,
      operator: operator,
      expected: expected,
    );

ApiAssertion _header(
  ApiAssertionOperator operator,
  String name, [
  String expected = '',
]) => ApiAssertion(
  type: ApiAssertionType.header,
  operator: operator,
  target: name,
  expected: expected,
);

ApiAssertion _body(
  ApiAssertionOperator operator,
  String expected, {
  String target = '',
}) => ApiAssertion(
  type: ApiAssertionType.body,
  operator: operator,
  target: target,
  expected: expected,
);

void main() {
  group('status assertions', () {
    test('equals passes and fails with actual code', () {
      final pass = _one(_status(ApiAssertionOperator.equals, '200'));
      expect(pass.passed, isTrue);
      expect(pass.actual, '200');

      final fail = _one(
        _status(ApiAssertionOperator.equals, '200'),
        status: 404,
      );
      expect(fail.failed, isTrue);
      expect(fail.description, contains('404'));
      expect(fail.description, contains('not 200'));
    });

    test('equals rejects a non-integer expected value', () {
      final result = _one(_status(ApiAssertionOperator.equals, 'ok'));
      expect(result.failed, isTrue);
      expect(result.description, contains('not an integer'));
    });

    test('in range understands classes and numeric ranges', () {
      expect(
        _one(
          _status(ApiAssertionOperator.inRange, '').copy(target: '2xx'),
          status: 204,
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _status(ApiAssertionOperator.inRange, '').copy(target: '2xx'),
          status: 301,
        ).failed,
        isTrue,
      );
      expect(
        _one(
          _status(ApiAssertionOperator.inRange, '').copy(target: '200-299'),
          status: 299,
        ).passed,
        isTrue,
      );
      expect(
        _one(_status(ApiAssertionOperator.inRange, '2xx'), status: 200).passed,
        isTrue,
        reason: 'expected is a fallback when target is empty',
      );
      expect(
        _one(_status(ApiAssertionOperator.inRange, '').copy(target: '200-100'))
            .description,
        contains('greater'),
      );
      expect(
        _one(_status(ApiAssertionOperator.inRange, '').copy(target: 'nope'))
            .description,
        contains('2xx'),
      );
    });

    test('one of accepts comma lists and JSON arrays', () {
      expect(
        _one(
          _status(ApiAssertionOperator.oneOf, '200, 201, 204'),
          status: 204,
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _status(ApiAssertionOperator.oneOf, '[200, 201]'),
          status: 201,
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _status(ApiAssertionOperator.oneOf, '200, 201'),
          status: 500,
        ).failed,
        isTrue,
      );
      expect(
        _one(_status(ApiAssertionOperator.oneOf, '')).description,
        contains('empty'),
      );
      expect(
        _one(_status(ApiAssertionOperator.oneOf, '200, ok')).description,
        contains('not a status code'),
      );
      expect(
        _one(_status(ApiAssertionOperator.oneOf, '[200,')).description,
        contains('invalid JSON array'),
      );
    });
  });

  group('duration assertions', () {
    test('less than is strictly below the limit', () {
      expect(
        _one(
          _duration(ApiAssertionOperator.lessThan, '100'),
          durationMs: 99,
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _duration(ApiAssertionOperator.lessThan, '100'),
          durationMs: 100,
        ).failed,
        isTrue,
      );
    });

    test('at most includes the limit and accepts an ms suffix', () {
      final pass = _one(
        _duration(ApiAssertionOperator.atMost, '100ms'),
        durationMs: 100,
      );
      expect(pass.passed, isTrue);
      expect(pass.expected, contains('≤ 100 ms'));
      expect(pass.actual, '100 ms');
    });

    test('malformed and negative limits fail cleanly', () {
      expect(
        _one(_duration(ApiAssertionOperator.atMost, 'soon')).description,
        contains('not an integer'),
      );
      expect(
        _one(_duration(ApiAssertionOperator.atMost, '-1')).description,
        contains('negative'),
      );
    });
  });

  group('header assertions', () {
    test('exists is case-insensitive on the name', () {
      final headers = _headers({'content-type': 'application/json'});
      expect(
        _one(
          _header(ApiAssertionOperator.exists, 'Content-Type'),
          headers: headers,
        ).passed,
        isTrue,
      );
      final missing = _one(
        _header(ApiAssertionOperator.exists, 'X-Trace'),
        headers: headers,
      );
      expect(missing.failed, isTrue);
      expect(missing.actual, '(missing)');
    });

    test('equals matches any repeated value or the joined value', () {
      final headers = [
        ApiKeyValue(key: 'Set-Cookie', value: 'a=1'),
        ApiKeyValue(key: 'set-cookie', value: 'b=2'),
      ];
      expect(
        _one(
          _header(ApiAssertionOperator.equals, 'Set-Cookie', 'b=2'),
          headers: headers,
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _header(ApiAssertionOperator.equals, 'Set-Cookie', 'a=1, b=2'),
          headers: headers,
        ).passed,
        isTrue,
      );
      final fail = _one(
        _header(ApiAssertionOperator.equals, 'Set-Cookie', 'c=3'),
        headers: headers,
      );
      expect(fail.failed, isTrue);
      expect(fail.actual, 'a=1, b=2');
    });

    test('contains checks repeated values and reports missing headers', () {
      final headers = _headers({'x-meta': 'alpha,beta'});
      expect(
        _one(
          _header(ApiAssertionOperator.contains, 'X-Meta', 'beta'),
          headers: headers,
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _header(ApiAssertionOperator.contains, 'X-Meta', 'gamma'),
          headers: headers,
        ).failed,
        isTrue,
      );
      expect(
        _one(
          _header(ApiAssertionOperator.contains, 'X-Missing', 'beta'),
          headers: headers,
        ).actual,
        '(missing)',
      );
    });

    test('empty name or value is a failure, not a throw', () {
      expect(
        _one(_header(ApiAssertionOperator.exists, ' ')).description,
        contains('name is empty'),
      );
      expect(
        _one(_header(ApiAssertionOperator.contains, 'X', ' ')).description,
        contains('text to match is empty'),
      );
    });
  });

  group('body text assertions', () {
    test('contains is case-sensitive and handles malformed UTF-8', () {
      expect(
        _one(
          _body(ApiAssertionOperator.contains, 'hello'),
          body: 'hello',
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _body(ApiAssertionOperator.contains, 'Hello'),
          body: 'hello',
        ).failed,
        isTrue,
      );
      final malformed = Uint8List.fromList([0x68, 0x69, 0xFF]);
      final result = evaluateApiAssertions(
        [_body(ApiAssertionOperator.contains, 'hi')],
        status: 200,
        durationMs: 1,
        body: malformed,
      ).single;
      expect(result.passed, isTrue);
    });

    test('empty text is rejected', () {
      expect(
        _one(_body(ApiAssertionOperator.contains, ' '), body: 'x').description,
        contains('text to match is empty'),
      );
    });
  });

  group('JSON body assertions', () {
    test('structural equality ignores key order and numeric spelling', () {
      final result = _one(
        _body(ApiAssertionOperator.equalsJson, '{"a":[1.0,true],"b":2}'),
        body: '{"b":2,"a":[1,true]}',
      );
      expect(result.passed, isTrue);

      final fail = _one(
        _body(ApiAssertionOperator.equalsJson, '{"a":2}'),
        body: '{"a":1}',
      );
      expect(fail.failed, isTrue);
      expect(fail.expected, '{"a":2}');
      expect(fail.actual, '{"a":1}');
    });

    test('invalid expected JSON and empty bodies fail cleanly', () {
      expect(
        _one(
          _body(ApiAssertionOperator.equalsJson, '{oops'),
          body: '{"a":1}',
        ).description,
        contains('Expected JSON is not valid'),
      );
      expect(
        _one(
          _body(ApiAssertionOperator.equalsJson, '{}'),
          body: '',
        ).description,
        contains('not valid JSON'),
      );
    });

    test('JSON checks fail clearly on a non-JSON body', () {
      expect(
        _one(
          _body(ApiAssertionOperator.equalsJson, '{"a":1}'),
          body: '<html>nope</html>',
        ).description,
        contains('not valid JSON'),
      );
      expect(
        _one(
          _body(ApiAssertionOperator.jsonPathExists, '', target: 'a'),
          body: 'not json',
        ).description,
        contains('not valid JSON'),
      );
    });

    test('the JSON parse cap produces a visible failure', () {
      final result = _one(
        _body(ApiAssertionOperator.equalsJson, '{"a":1}'),
        body: '{"a":1}',
        limits: const ApiAssertionLimits(maxJsonBytes: 4),
      );
      expect(result.failed, isTrue);
      expect(result.actual, '(not parsed)');
      expect(result.description, contains('JSON parse cap'));
    });
  });

  group('JSON path subset', () {
    final document = jsonDecode(
      '{"user":{"name":"Ada","tags":["x","y"]},'
      '"items":[{"id":7},{"id":9}],'
      '"a b":{"c":true},"a\\"b":3,"nothing":null}',
    );

    test('resolves nested keys, indexes, quoted keys and roots', () {
      expect(resolveApiJsonPath(document, 'user.name').value, 'Ada');
      expect(resolveApiJsonPath(document, r'$.user.name').value, 'Ada');
      expect(resolveApiJsonPath(document, 'items[1].id').value, 9);
      expect(resolveApiJsonPath(document, 'user.tags[0]').value, 'x');
      expect(resolveApiJsonPath(document, '["a b"].c').value, isTrue);
      expect(resolveApiJsonPath(document, r'$["a b"]["c"]').value, isTrue);
      expect(resolveApiJsonPath(document, r'["a\"b"]').value, 3);
      expect(resolveApiJsonPath(document, '').value, document);
      expect(resolveApiJsonPath(document, r'$').value, document);
      expect(resolveApiJsonPath(document, 'nothing').found, isTrue);
      expect(resolveApiJsonPath(document, 'nothing').value, isNull);
    });

    test('missing keys and indexes are missing, not path errors', () {
      final key = resolveApiJsonPath(document, 'user.missing');
      expect(key.found, isFalse);
      expect(key.error, isNull);

      final index = resolveApiJsonPath(document, 'items[8]');
      expect(index.found, isFalse);
      expect(index.error, isNull);
    });

    test('malformed paths report clear errors', () {
      final cases = <String, String>{
        'user.': 'expected a key',
        'items[abc]': 'not a non-negative integer',
        'items[0': 'unterminated',
        'user..name': 'empty key',
        'user[0]': 'cannot index an object',
        'user.name[0]': 'cannot index a string',
        '["a b]': 'unterminated quoted key',
        '["a b"': 'expected "]"',
        r'$user': 'unexpected',
      };
      for (final entry in cases.entries) {
        final result = resolveApiJsonPath(document, entry.key);
        expect(result.error, isNotNull, reason: entry.key);
        expect(result.error, contains(entry.value), reason: entry.key);
      }
    });

    test('path operators report found, missing and invalid separately', () {
      expect(
        _one(
          _body(
            ApiAssertionOperator.jsonPathExists,
            '',
            target: 'user.tags[1]',
          ),
          body: jsonEncode(document),
        ).passed,
        isTrue,
      );
      final missing = _one(
        _body(ApiAssertionOperator.jsonPathExists, '', target: 'user.missing'),
        body: jsonEncode(document),
      );
      expect(missing.failed, isTrue);
      expect(missing.actual, '(missing)');

      final invalid = _one(
        _body(ApiAssertionOperator.jsonPathExists, '', target: 'items[abc]'),
        body: jsonEncode(document),
      );
      expect(invalid.failed, isTrue);
      expect(invalid.actual, '(invalid path)');
      expect(invalid.description, contains('Invalid JSON path'));
    });

    test('path equals decodes JSON literals and falls back to text', () {
      expect(
        _one(
          _body(
            ApiAssertionOperator.jsonPathEquals,
            '9',
            target: 'items[1].id',
          ),
          body: jsonEncode(document),
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _body(
            ApiAssertionOperator.jsonPathEquals,
            '"Ada"',
            target: 'user.name',
          ),
          body: jsonEncode(document),
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _body(
            ApiAssertionOperator.jsonPathEquals,
            'Ada',
            target: 'user.name',
          ),
          body: jsonEncode(document),
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _body(ApiAssertionOperator.jsonPathEquals, 'null', target: 'nothing'),
          body: jsonEncode(document),
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _body(
            ApiAssertionOperator.jsonPathEquals,
            '8',
            target: 'items[1].id',
          ),
          body: jsonEncode(document),
        ).failed,
        isTrue,
      );
    });

    test('path contains supports strings, arrays and object keys', () {
      expect(
        _one(
          _body(
            ApiAssertionOperator.jsonPathContains,
            'da',
            target: 'user.name',
          ),
          body: jsonEncode(document),
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _body(
            ApiAssertionOperator.jsonPathContains,
            '"y"',
            target: 'user.tags',
          ),
          body: jsonEncode(document),
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _body(ApiAssertionOperator.jsonPathContains, 'c', target: '["a b"]'),
          body: jsonEncode(document),
        ).passed,
        isTrue,
      );
      expect(
        _one(
          _body(
            ApiAssertionOperator.jsonPathContains,
            '"z"',
            target: 'user.tags',
          ),
          body: jsonEncode(document),
        ).failed,
        isTrue,
      );
    });

    test('an empty path is a failure', () {
      expect(
        _one(
          _body(ApiAssertionOperator.jsonPathExists, '', target: ''),
          body: '{}',
        ).description,
        contains('path is empty'),
      );
    });
  });

  group('content type assertions', () {
    test('contains is case-insensitive and uses the explicit value', () {
      final assertion = ApiAssertion(
        type: ApiAssertionType.contentType,
        operator: ApiAssertionOperator.contains,
        expected: 'JSON',
      );
      expect(
        _one(assertion, contentType: 'Application/JSON; charset=utf-8').passed,
        isTrue,
      );
      expect(_one(assertion).actual, '(missing)');
    });

    test('falls back to the content-type response header', () {
      final assertion = ApiAssertion(
        type: ApiAssertionType.contentType,
        operator: ApiAssertionOperator.contains,
        expected: 'text/plain',
      );
      expect(
        _one(
          assertion,
          headers: _headers({'Content-Type': 'text/plain; charset=utf-8'}),
        ).passed,
        isTrue,
      );
      expect(
        _one(
          assertion.copy(expected: ' '),
          contentType: 'text/plain',
        ).description,
        contains('text is empty'),
      );
    });
  });

  group('limits and malformed input', () {
    test('disabled assertions are skipped', () {
      final result = _evaluate([
        _status(ApiAssertionOperator.equals, '200').copy(enabled: false),
      ]);
      expect(result, isEmpty);
    });

    test('the assertion cap is reported as a failing result', () {
      final assertions = [
        for (var i = 0; i < 3; i++) _status(ApiAssertionOperator.equals, '200'),
      ];
      final results = _evaluate(
        assertions,
        limits: const ApiAssertionLimits(maxAssertions: 2),
      );
      expect(results, hasLength(3));
      expect(results.take(2).every((result) => result.passed), isTrue);
      expect(results.last.name, 'Assertion limit');
      expect(results.last.failed, isTrue);
      expect(results.last.description, contains('1 assertion was skipped'));
    });

    test('a zero cap still returns a visible result', () {
      final results = _evaluate([
        _status(ApiAssertionOperator.equals, '200'),
      ], limits: const ApiAssertionLimits(maxAssertions: 0));
      expect(results, hasLength(1));
      expect(results.single.name, 'Assertion limit');
    });

    test('an operator that is invalid for its type fails without throwing', () {
      final result = _one(_status(ApiAssertionOperator.contains, '200'));
      expect(result.failed, isTrue);
      expect(result.description, contains('not valid'));
    });

    test('every type/operator pair survives nonsense input', () {
      final assertions = <ApiAssertion>[];
      for (final type in ApiAssertionType.values) {
        for (final operator in type.operators) {
          assertions.add(
            ApiAssertion(
              type: type,
              operator: operator,
              target: '[[[bad',
              expected: String.fromCharCodes([0x1, 0x2, 0xFFFF]),
            ),
          );
        }
      }
      expect(
        () => _evaluate(
          assertions,
          status: -1,
          durationMs: -1,
          body: '%not-json',
        ),
        returnsNormally,
      );
    });

    test('fromJson tolerates unknown values and round-trips known ones', () {
      final warnings = <String>[];
      final parsed = ApiAssertion.fromJson({
        'type': 'wat',
        'operator': 'contains',
        'expected': 200,
        'enabled': 'false',
      }, warnings: warnings);
      expect(parsed.type, ApiAssertionType.status);
      expect(parsed.operator, ApiAssertionOperator.equals);
      expect(parsed.expected, '200');
      expect(parsed.enabled, isFalse);
      expect(warnings.join('\n'), contains('Unsupported assertion type'));
      expect(warnings.join('\n'), contains('not valid for Status'));

      final original = buildJsonPathEqualsAssertion(r'$.items[0].id', 7);
      final restored = ApiAssertion.fromJson(original.toJson());
      expect(restored.toJson(), original.toJson());
      expect(restored.displayName, contains('items[0].id'));
    });
  });

  group('builders and response evaluation', () {
    test('common builders produce passing assertions', () {
      final assertion = buildPostmanAssertions(
        status: 200,
        maxDurationMs: 500,
        contentTypeContains: 'json',
        headerContains: {'X-Trace': 'abc'},
        jsonPathEquals: {'data.id': 7},
      );
      final results = evaluateApiAssertions(
        assertion,
        status: 200,
        durationMs: 120,
        headers: _headers({
          'content-type': 'application/json',
          'x-trace': 'abc-123',
        }),
        body: _bytes('{"data":{"id":7}}'),
      );
      expect(results, hasLength(assertion.length));
      expect(results.every((result) => result.passed), isTrue);
    });

    test('evaluateApiResponse reads status, time, headers and body', () {
      final response = ApiResponseView(
        status: 201,
        durationMs: 42,
        headers: _headers({'Content-Type': 'application/json'}),
        body: _bytes('{"ok":true}'),
      );
      final results = evaluateApiResponse(response, [
        buildStatusAssertion(201),
        buildResponseTimeAssertion(50),
        buildHeaderContainsAssertion('content-type', 'json'),
        buildJsonPathEqualsAssertion('ok', true),
      ]);
      expect(results, hasLength(4));
      expect(results.every((result) => result.passed), isTrue);
    });

    test('result descriptions use a custom name when supplied', () {
      final result = _one(
        buildStatusAssertion(404, name: 'Not found'),
        status: 404,
      );
      expect(result.name, 'Not found');
      expect(result.description, 'Not found');
    });
  });
}
