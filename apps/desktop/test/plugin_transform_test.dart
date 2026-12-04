import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_history.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_hook.dart';
import 'package:htk_desktop/src/plugins/plugin_transform.dart';

class _FakeRunner extends PluginHookRunner {
  final List<HookRunRequest> calls = [];
  final Map<String, HookRunResult> results = {};
  Completer<HookRunResult>? hang;

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) {
    calls.add(request);
    final waiting = hang;
    if (waiting != null) return waiting.future;
    return Future.value(
      results[request.source] ??
          const HookRunResult.failure('No fake result configured.'),
    );
  }
}

Plugin _plugin(String id, {String? source, List<String>? hooks}) => Plugin(
  id: id,
  name: id,
  source: source ?? id,
  hooks: hooks ?? const [requestHookId, responseHookId],
);

Map<String, dynamic> _document() => {
  'method': 'GET',
  'url': 'https://api.test/v1/items',
  'headers': [
    {'name': 'X-Original', 'value': 'one'},
  ],
  'body': {'mode': 'none', 'text': '', 'base64': ''},
  'settings': {'timeout_ms': 1000, 'follow_redirects': true},
  'auth': {'type': 'digest'},
  'context_id': 'col_1',
};

HookRunResult _json(Object value) => HookRunResult.success(jsonEncode(value));

ApiResponseView _response() => ApiResponseView(
  status: 200,
  headers: [
    ApiKeyValue(key: 'content-type', value: 'application/json'),
    ApiKeyValue(key: 'x-real', value: 'keep'),
  ],
  trailers: [ApiKeyValue(key: 'x-trailer', value: 'trailer-value')],
  body: Uint8List.fromList(utf8.encode('{"ok":true}')),
  durationMs: 42,
  finalUrl: 'https://api.test/final',
  redirectCount: 2,
  protocol: 'h2',
  error: '',
);

void main() {
  group('request transforms', () {
    test(
      'runs selected plugins in order and feeds each the latest document',
      () async {
        final runner = _FakeRunner();
        runner.results['first'] = _json({
          'request': {
            'method': 'POST',
            'headers': {'X-First': 'yes'},
          },
        });
        runner.results['second'] = _json({
          'request': {
            'url': 'https://api.test/v2/items',
            'body': {'mode': 'raw', 'text': 'second'},
          },
        });
        final service = PluginTransformService(runner: runner);

        final result = await service.transformRequest(
          document: _document(),
          plugins: [_plugin('first'), _plugin('second')],
        );

        expect(runner.calls.map((call) => call.source), ['first', 'second']);
        expect(
          runner.calls.every((call) => call.hook == requestHookId),
          isTrue,
        );
        expect((runner.calls.first.input['request'] as Map)['method'], 'GET');
        expect((runner.calls.last.input['request'] as Map)['method'], 'POST');
        expect(result['method'], 'POST');
        expect(result['url'], 'https://api.test/v2/items');
        expect(result['headers'], [
          {'name': 'X-First', 'value': 'yes'},
        ]);
        expect(result['body'], {'mode': 'raw', 'text': 'second'});
        // Settings, auth and the cookie-jar context are never plugin-editable.
        expect(result['settings'], _document()['settings']);
        expect(result['auth'], _document()['auth']);
        expect(result['context_id'], 'col_1');
      },
    );

    test(
      'accepts direct request fields and preserves untouched fields',
      () async {
        final runner = _FakeRunner()
          ..results['one'] = _json({
            'headers': [
              {'name': 'X-Changed', 'value': 'two'},
            ],
          });
        final service = PluginTransformService(runner: runner);

        final result = await service.transformRequest(
          document: _document(),
          plugins: [_plugin('one')],
        );

        expect(result['method'], 'GET');
        expect(result['url'], 'https://api.test/v1/items');
        expect(result['body'], _document()['body']);
        expect(result['headers'], [
          {'name': 'X-Changed', 'value': 'two'},
        ]);
      },
    );

    test('does nothing with an empty selection', () async {
      final runner = _FakeRunner();
      final service = PluginTransformService(runner: runner);
      final document = _document();

      final result = await service.transformRequest(
        document: document,
        plugins: const [],
      );

      expect(runner.calls, isEmpty);
      expect(result, document);
      expect(result, isNot(same(document)));
    });

    test('rejects non-JSON, non-object and empty output', () async {
      final runner = _FakeRunner();
      final service = PluginTransformService(runner: runner);

      runner.results['broken'] = const HookRunResult.success('{nope');
      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('broken')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            contains('invalid JSON'),
          ),
        ),
      );

      runner.results['array'] = _json([1, 2]);
      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('array')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            contains('must return a JSON object'),
          ),
        ),
      );

      runner.results['empty'] = _json({'hook': 'request'});
      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('empty')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            contains('no method, url, headers or body'),
          ),
        ),
      );
    });

    test('rejects malformed methods, URLs, headers and bodies', () async {
      final runner = _FakeRunner();
      final service = PluginTransformService(runner: runner);

      runner.results['method'] = _json({'method': 7});
      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('method')],
        ),
        throwsA(isA<PluginTransformException>()),
      );

      runner.results['header'] = _json({
        'headers': [
          {'name': 'X-Bad', 'value': 7},
        ],
      });
      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('header')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            contains('string names and values'),
          ),
        ),
      );

      runner.results['body'] = _json({
        'body': {'mode': 'unsupported', 'text': 'x'},
      });
      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('body')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            contains('unsupported request body mode'),
          ),
        ),
      );

      runner.results['url'] = _json({'url': 'https://api.test/a\nb'});
      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('url')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            contains('newline'),
          ),
        ),
      );
    });

    test('reports a plugin timeout with the plugin name', () async {
      final runner = _FakeRunner()..hang = Completer<HookRunResult>();
      final service = PluginTransformService(
        runner: runner,
        timeout: const Duration(milliseconds: 20),
      );

      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('slow')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            allOf(contains('slow'), contains('timed out')),
          ),
        ),
      );
    });

    test('rejects oversized output before parsing', () async {
      final runner = _FakeRunner()
        ..results['huge'] = HookRunResult.success(
          'x' * (pluginTransformMaxOutputChars + 1),
        );
      final service = PluginTransformService(runner: runner);

      await expectLater(
        service.transformRequest(
          document: _document(),
          plugins: [_plugin('huge')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            contains('too much output'),
          ),
        ),
      );
    });
  });

  group('response transforms', () {
    test(
      'changes status, headers and body and preserves response metadata',
      () async {
        final runner = _FakeRunner()
          ..results['response'] = _json({
            'response': {
              'status': 201,
              'headers': {'Content-Type': 'text/plain', 'X-New': 'yes'},
              'bodyBase64': base64Encode(utf8.encode('changed')),
            },
          });
        final service = PluginTransformService(runner: runner);

        final result = await service.transformResponse(
          response: _response(),
          plugins: [_plugin('response')],
        );

        expect(runner.calls.single.hook, responseHookId);
        expect(runner.calls.single.input['hook'], responseHookId);
        final input = runner.calls.single.input['response'] as Map;
        expect(input['status'], 200);
        expect(input['bodyBase64'], base64Encode(utf8.encode('{"ok":true}')));
        expect(input['contentType'], 'application/json');

        expect(result.status, 201);
        expect(result.headers.map((header) => (header.key, header.value)), [
          ('Content-Type', 'text/plain'),
          ('X-New', 'yes'),
        ]);
        expect(utf8.decode(result.body), 'changed');
        expect(result.trailers.single.value, 'trailer-value');
        expect(result.durationMs, 42);
        expect(result.finalUrl, 'https://api.test/final');
        expect(result.redirectCount, 2);
        expect(result.protocol, 'h2');
        expect(result.error, '');
      },
    );

    test(
      'contentType updates the matching header without losing others',
      () async {
        final runner = _FakeRunner()
          ..results['type'] = _json({
            'response': {'contentType': 'text/csv'},
          });
        final service = PluginTransformService(runner: runner);

        final result = await service.transformResponse(
          response: _response(),
          plugins: [_plugin('type')],
        );

        expect(result.headerValue('content-type'), 'text/csv');
        expect(result.headerValue('x-real'), 'keep');
      },
    );

    test('rejects invalid status, headers, base64 and empty output', () async {
      final runner = _FakeRunner();
      final service = PluginTransformService(runner: runner);
      Future<void> expectFailure(String source, Object output) async {
        runner.results[source] = _json(output);
        await expectLater(
          service.transformResponse(
            response: _response(),
            plugins: [_plugin(source)],
          ),
          throwsA(isA<PluginTransformException>()),
        );
      }

      await expectFailure('status', {
        'response': {'status': 999},
      });
      await expectFailure('headers', {
        'response': {
          'headers': [
            {'name': 'X-Bad', 'value': 3},
          ],
        },
      });
      await expectFailure('base64', {
        'response': {'bodyBase64': 'not base64 !!!'},
      });
      await expectFailure('contentType', {
        'response': {'contentType': 'text/plain\nX-Injected: yes'},
      });
      await expectFailure('empty', {
        'response': {'hook': 'response'},
      });
    });

    test('rejects a hook body above the response body cap', () async {
      final runner = _FakeRunner()
        ..results['big'] = _json({
          'response': {
            'bodyBase64': base64Encode(
              Uint8List(pluginTransformMaxBodyBytes + 1),
            ),
          },
        });
      final service = PluginTransformService(runner: runner);

      await expectLater(
        service.transformResponse(
          response: _response(),
          plugins: [_plugin('big')],
        ),
        throwsA(
          isA<PluginTransformException>().having(
            (error) => error.message,
            'message',
            contains('larger than'),
          ),
        ),
      );
    });

    test('does nothing with an empty selection', () async {
      final runner = _FakeRunner();
      final service = PluginTransformService(runner: runner);
      final response = _response();

      final result = await service.transformResponse(
        response: response,
        plugins: const [],
      );

      expect(runner.calls, isEmpty);
      expect(result, same(response));
    });
  });
}
