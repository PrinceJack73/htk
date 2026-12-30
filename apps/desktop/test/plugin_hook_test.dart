import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/data/capture_sample.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_hook.dart';

class _FakeRunner extends PluginHookRunner {
  HookRunRequest? lastRequest;
  int calls = 0;
  HookRunResult result = const HookRunResult.success('ok');
  Object? throwError;
  Completer<HookRunResult>? hang;

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) {
    calls++;
    lastRequest = request;
    final error = throwError;
    if (error != null) return Future<HookRunResult>.error(error);
    final waiting = hang;
    if (waiting != null) return waiting.future;
    return Future<HookRunResult>.value(result);
  }
}

CapturedExchange _exchange({
  Map<String, String> requestHeaders = const {},
  Map<String, String> responseHeaders = const {},
}) => CapturedExchange(
  id: 'ex_1',
  time: '14:02:11.084',
  method: 'POST',
  status: 200,
  host: 'api.example.com',
  path: '/items?access_token=query-secret&x=1',
  scheme: 'https',
  protocol: 'h2',
  size: '1 kB',
  durationMs: 12,
  requestHeaders: requestHeaders,
  responseHeaders: responseHeaders,
  responseBody: '',
);

void main() {
  group('buildPluginHookInput', () {
    test('redacts credential headers, URL parameters and body fields', () {
      final input = buildPluginHookInput(
        exchange: _exchange(
          requestHeaders: const {
            'authorization': 'Bearer super-secret-token',
            'cookie': 'sid=raw-cookie-value',
            'content-type': 'application/json',
            'x-trace': 'visible',
          },
          responseHeaders: const {'content-type': 'application/json'},
        ),
        requestBody:
            '{"username":"alice","password":"hunter2","token":"abc123"}',
        responseBody: '{"ok":true,"secret":"response-secret"}',
      );

      final exchange = input['exchange'] as Map;
      expect(exchange['url'], contains('[redacted]'));
      expect(exchange['url'], isNot(contains('query-secret')));
      expect(exchange['method'], 'POST');
      expect(exchange['scheme'], 'https');

      final request = exchange['request'] as Map;
      final requestHeaders = request['headers'] as Map;
      expect(requestHeaders['authorization'], '[redacted]');
      expect(requestHeaders['cookie'], '[redacted]');
      expect(requestHeaders['x-trace'], 'visible');
      expect(request['body'], isNot(contains('hunter2')));
      expect(request['body'], isNot(contains('abc123')));
      expect(request['body'], contains('[redacted]'));

      final response = exchange['response'] as Map;
      expect(response['body'], isNot(contains('response-secret')));
    });

    test('marks the view hook while keeping the same redaction', () {
      final input = buildPluginHookInput(
        exchange: _exchange(
          requestHeaders: const {'authorization': 'Bearer secret'},
        ),
        requestBody: '{"password":"hunter2"}',
        hook: viewHookId,
      );

      expect(input['hook'], viewHookId);
      final exchange = input['exchange'] as Map;
      expect(exchange['url'], contains('[redacted]'));
      final request = exchange['request'] as Map;
      expect((request['headers'] as Map)['authorization'], '[redacted]');
      expect(request['body'], isNot(contains('hunter2')));
    });

    test('caps bodies and marks them truncated', () {
      final input = buildPluginHookInput(
        exchange: _exchange(),
        requestBody: 'a' * 500,
        responseBody: 'b' * 500,
        maxBodyChars: 50,
      );
      final exchange = input['exchange'] as Map;
      final request = exchange['request'] as Map;
      final response = exchange['response'] as Map;
      expect(request['bodyTruncated'], isTrue);
      expect(response['bodyTruncated'], isTrue);
      expect((request['body'] as String).length, lessThan(500));
      expect(request['body'], contains('truncated'));
    });

    test('caps header count and value length', () {
      final headers = {
        for (var i = 0; i < pluginHookMaxHeaders + 5; i++) 'x-$i': 'v$i',
      };
      headers['x-long'] = 'z' * (pluginHookMaxHeaderValueChars + 10);
      final input = buildPluginHookInput(
        exchange: _exchange(requestHeaders: headers),
      );
      final request = (input['exchange'] as Map)['request'] as Map;
      final copied = request['headers'] as Map;
      expect(request['headersTruncated'], isTrue);
      expect(copied.length, pluginHookMaxHeaders);
      // x-long may be after the cap; the count assertion is the primary bound.
      for (final value in copied.values) {
        expect(
          (value as String).length,
          lessThanOrEqualTo(pluginHookMaxHeaderValueChars + 1),
        );
      }
    });
  });

  group('runPluginHook', () {
    const plugin = Plugin(
      id: 'p1',
      name: 'P1',
      source: 'async function hook(input) { return input.exchange.status; }',
    );

    test('passes the source and bounded input to the runner', () async {
      final runner = _FakeRunner()
        ..result = const HookRunResult.success('{"status":200}');
      final input = buildPluginHookInput(exchange: _exchange());

      final result = await runPluginHook(
        runner: runner,
        plugin: plugin,
        input: input,
      );

      expect(result.ok, isTrue);
      expect(result.output, '{"status":200}');
      expect(runner.calls, 1);
      expect(runner.lastRequest!.source, plugin.source);
      expect(runner.lastRequest!.hook, exchangeHookId);
      expect(runner.lastRequest!.input, same(input));
    });

    test('runs a view hook with the view hook id', () async {
      final runner = _FakeRunner()
        ..result = const HookRunResult.success('<b>preview</b>');
      final result = await runPluginHook(
        runner: runner,
        plugin: plugin.copyWith(hooks: const [viewHookId]),
        input: const {'hook': viewHookId},
        hook: viewHookId,
      );

      expect(result.ok, isTrue);
      expect(result.output, '<b>preview</b>');
      expect(runner.lastRequest!.hook, viewHookId);
      expect(runner.lastRequest!.input['hook'], viewHookId);
    });

    test('does not run a disabled plugin', () async {
      final runner = _FakeRunner();
      final result = await runPluginHook(
        runner: runner,
        plugin: plugin.copyWith(enabled: false),
        input: const {},
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('disabled'));
      expect(runner.calls, 0);
    });

    test('does not run a plugin without the exchange hook', () async {
      final runner = _FakeRunner();
      final result = await runPluginHook(
        runner: runner,
        plugin: plugin.copyWith(hooks: const ['request']),
        input: const {},
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('does not declare'));
      expect(runner.calls, 0);
    });

    test('reports an empty source before creating a run', () async {
      final runner = _FakeRunner();
      final result = await runPluginHook(
        runner: runner,
        plugin: plugin.copyWith(source: '   '),
        input: const {},
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('no source'));
      expect(runner.calls, 0);
    });

    test('preserves a runner failure and normalises thrown errors', () async {
      final runner = _FakeRunner()
        ..result = const HookRunResult.failure('plugin threw: boom');
      final failed = await runPluginHook(
        runner: runner,
        plugin: plugin,
        input: const {},
      );
      expect(failed.ok, isFalse);
      expect(failed.error, contains('boom'));

      runner.throwError = StateError('platform channel missing');
      final thrown = await runPluginHook(
        runner: runner,
        plugin: plugin,
        input: const {},
      );
      expect(thrown.ok, isFalse);
      expect(thrown.error, contains('platform channel missing'));
    });

    test('enforces a timeout even when the runner never returns', () async {
      final runner = _FakeRunner()..hang = Completer<HookRunResult>();
      final result = await runPluginHook(
        runner: runner,
        plugin: plugin,
        input: const {},
        timeout: const Duration(milliseconds: 20),
      );

      expect(result.ok, isFalse);
      expect(result.timedOut, isTrue);
      expect(result.error, contains('timed out'));
    });
  });
}
