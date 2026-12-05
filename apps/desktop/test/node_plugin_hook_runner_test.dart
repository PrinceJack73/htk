import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/plugins/node_plugin_hook_runner.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_hook.dart';
import 'package:htk_desktop/src/plugins/plugin_process.dart';

HookRunRequest _request({
  String source = 'async function hook(input) { return input; }',
  String hook = 'exchange',
  Map<String, Object?> input = const {
    'hook': 'exchange',
    'exchange': {'status': 200},
  },
}) => HookRunRequest(id: 'test-1', hook: hook, source: source, input: input);

/// Runs the real Node + sandbox-exec stack. Skip clearly on machines without
/// the optional runtime instead of failing the plugin suite.
String? _sandboxSkipReason() {
  final nodePath = resolvePluginNodePath();
  if (nodePath == null) return 'node was not found on PATH';
  if (!isExecutableFile(pluginNodeSandboxExecPath)) {
    return '$pluginNodeSandboxExecPath is not available';
  }
  try {
    final probe = Process.runSync(pluginNodeSandboxExecPath, [
      '-p',
      pluginNodeSandboxProfile,
      nodePath,
      '--permission',
      '-e',
      'process.exit(0)',
    ], environment: pluginNodeEnvironment);
    if (probe.exitCode != 0) {
      return 'node --permission could not run under sandbox-exec '
          '(exit ${probe.exitCode})';
    }
  } on Object catch (error) {
    return 'node + sandbox-exec probe failed: $error';
  }
  return null;
}

class _FakeProcess implements PluginProcess {
  final _stdout = StreamController<List<int>>();
  final _stderr = StreamController<List<int>>();
  final _exit = Completer<int>();
  final List<int> stdin = [];
  bool killed = false;
  void Function()? onCloseStdin;

  @override
  Stream<List<int>> get stdout => _stdout.stream;

  @override
  Stream<List<int>> get stderr => _stderr.stream;

  @override
  Future<int> get exitCode => _exit.future;

  @override
  void writeStdin(List<int> data) => stdin.addAll(data);

  @override
  Future<void> closeStdin() async {
    onCloseStdin?.call();
  }

  @override
  void kill() {
    killed = true;
    _close(code: -9);
  }

  void finish({
    List<int> out = const [],
    List<int> err = const [],
    int code = 0,
  }) {
    if (out.isNotEmpty) _stdout.add(out);
    if (err.isNotEmpty) _stderr.add(err);
    _close(code: code);
  }

  Future<void> _close({required int code}) async {
    if (!_stdout.isClosed) await _stdout.close();
    if (!_stderr.isClosed) await _stderr.close();
    if (!_exit.isCompleted) _exit.complete(code);
  }
}

void main() {
  group('NodePluginHookRunner process sandbox', () {
    test('runs a plugin and round-trips JSON input and output', () async {
      final runner = NodePluginHookRunner();
      final result = await runner.run(
        _request(
          source:
              'async function hook(input) { '
              'return { status: input.exchange.status, hook: input.hook }; }',
        ),
        timeout: const Duration(seconds: 5),
      );

      expect(result.ok, isTrue, reason: result.error);
      final output = jsonDecode(result.output) as Map;
      expect(output['status'], 200);
      expect(output['hook'], 'exchange');
    });

    test('supports window.hook and ignores protocol writes', () async {
      final runner = NodePluginHookRunner();
      final result = await runner.run(
        _request(
          hook: viewHookId,
          source:
              'window.hook = async (input) => { '
              'console.log("noise"); process.stdout.write("junk"); '
              'return "rendered " + input.n; };',
          input: const {'hook': viewHookId, 'n': 7},
        ),
        timeout: const Duration(seconds: 5),
      );

      expect(result.ok, isTrue, reason: result.error);
      expect(result.output, 'rendered 7');
    });

    test('reports malformed source as a failure', () async {
      final runner = NodePluginHookRunner();
      final result = await runner.run(
        _request(source: 'async function hook( {'),
        timeout: const Duration(seconds: 5),
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('parse'));
    });

    test('kills a synchronous infinite loop on timeout', () async {
      final runner = NodePluginHookRunner();
      final watch = Stopwatch()..start();
      final result = await runner.run(
        _request(source: 'async function hook() { while (true) {} }'),
        timeout: const Duration(milliseconds: 400),
      );
      watch.stop();

      expect(result.ok, isFalse);
      expect(result.timedOut, isTrue);
      expect(result.error, contains('timed out'));
      expect(watch.elapsed, lessThan(const Duration(seconds: 10)));
    });

    test('caps oversized output on the child and parent sides', () async {
      final runner = NodePluginHookRunner();
      final result = await runner.run(
        _request(
          source: "async function hook() { return 'x'.repeat(200000); }",
        ),
        timeout: const Duration(seconds: 5),
      );

      expect(result.ok, isTrue, reason: result.error);
      expect(
        result.output.length,
        lessThanOrEqualTo(pluginHookMaxOutputChars + 100),
      );
      expect(result.output, contains('output truncated'));
    });

    test('denies network access', () async {
      final runner = NodePluginHookRunner();
      final result = await runner.run(
        _request(
          source:
              'async function hook() { '
              "await fetch('https://example.com'); return 'network-ok'; }",
        ),
        timeout: const Duration(seconds: 5),
      );

      expect(result.ok, isFalse);
      expect(result.output, isEmpty);
      expect(
        result.error,
        anyOf(
          contains('fetch failed'),
          contains('denied'),
          contains('ENETUNREACH'),
          contains('EHOSTUNREACH'),
        ),
      );
    });

    test('denies filesystem reads through the permission model', () async {
      final runner = NodePluginHookRunner();
      final result = await runner.run(
        _request(
          source:
              'async function hook() { '
              'const fs = process.getBuiltinModule("node:fs"); '
              "return fs.readFileSync('/etc/hosts', 'utf8'); }",
        ),
        timeout: const Duration(seconds: 5),
      );

      expect(result.ok, isFalse);
      expect(
        result.error,
        anyOf(
          contains('ERR_ACCESS_DENIED'),
          contains('--allow-fs-read'),
          contains('Access to this API has been restricted'),
        ),
      );
    });

    test('maps a nonzero exit to a failure with stderr', () async {
      final runner = NodePluginHookRunner();
      final result = await runner.run(
        _request(source: 'async function hook() { process.exit(7); }'),
        timeout: const Duration(seconds: 5),
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('exited with code 7'));
    });
  }, skip: _sandboxSkipReason());

  group('NodePluginHookRunner injected process launcher', () {
    test(
      'spawns sandbox-exec with the fixed harness and bounded stdin',
      () async {
        final process = _FakeProcess();
        String? executable;
        List<String>? arguments;
        Map<String, String>? capturedEnvironment;

        final runner = NodePluginHookRunner(
          nodePath: '/test/node',
          sandboxExecPath: '/test/sandbox-exec',
          availabilityOverride: true,
          processLauncher: (exe, args, {environment}) async {
            executable = exe;
            arguments = args;
            capturedEnvironment = environment;
            return process;
          },
        );
        process.onCloseStdin = () => process.finish(
          out: utf8.encode(jsonEncode({'ok': true, 'output': 'done'})),
        );

        final result = await runner.run(
          _request(
            source: 'async function hook() { return 1; }',
            input: const {
              'hook': 'exchange',
              'exchange': {'status': 200},
            },
          ),
          timeout: const Duration(seconds: 2),
        );

        expect(result.ok, isTrue, reason: result.error);
        expect(result.output, 'done');
        expect(executable, '/test/sandbox-exec');
        expect(arguments, [
          '-p',
          pluginNodeSandboxProfile,
          '/test/node',
          '--permission',
          '-e',
          pluginNodeHarness,
        ]);
        expect(capturedEnvironment, pluginNodeEnvironment);
        final payload =
            jsonDecode(utf8.decode(process.stdin)) as Map<String, Object?>;
        expect(payload['source'], 'async function hook() { return 1; }');
        expect(payload['hook'], 'exchange');
        expect((payload['input'] as Map)['exchange'], {'status': 200});
        expect(payload['timeoutMs'], 2000);
      },
    );

    test('maps invalid stdout to a failure', () async {
      final process = _FakeProcess();
      final runner = NodePluginHookRunner(
        availabilityOverride: true,
        processLauncher: (_, _, {environment}) async => process,
      );
      process.onCloseStdin = () => process.finish(out: utf8.encode('not json'));

      final result = await runner.run(
        _request(),
        timeout: const Duration(seconds: 2),
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('invalid output'));
    });

    test('maps stderr and a nonzero exit to a failure', () async {
      final process = _FakeProcess();
      final runner = NodePluginHookRunner(
        availabilityOverride: true,
        processLauncher: (_, _, {environment}) async => process,
      );
      process.onCloseStdin = () => process.finish(
        out: utf8.encode('partial'),
        err: utf8.encode('node exploded'),
        code: 3,
      );

      final result = await runner.run(
        _request(),
        timeout: const Duration(seconds: 2),
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('exited with code 3'));
      expect(result.error, contains('node exploded'));
    });

    test('maps a signal exit to a failure', () async {
      final process = _FakeProcess();
      final runner = NodePluginHookRunner(
        availabilityOverride: true,
        processLauncher: (_, _, {environment}) async => process,
      );
      process.onCloseStdin = () =>
          process.finish(err: utf8.encode('killed'), code: -9);

      final result = await runner.run(
        _request(),
        timeout: const Duration(seconds: 2),
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('signal 9'));
      expect(result.error, contains('killed'));
    });

    test('fails when stdout exceeds the protocol budget', () async {
      final process = _FakeProcess();
      final runner = NodePluginHookRunner(
        availabilityOverride: true,
        processLauncher: (_, _, {environment}) async => process,
      );
      process.onCloseStdin = () => process.finish(
        out: List<int>.filled(pluginNodeMaxStdoutBytes + 1, 0x20),
      );

      final result = await runner.run(
        _request(),
        timeout: const Duration(seconds: 2),
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('too much output'));
    });

    test('fails when the launcher throws', () async {
      final runner = NodePluginHookRunner(
        availabilityOverride: true,
        processLauncher: (_, _, {environment}) async {
          throw const ProcessException('sandbox-exec', ['-p']);
        },
      );

      final result = await runner.run(
        _request(),
        timeout: const Duration(seconds: 2),
      );

      expect(result.ok, isFalse);
      expect(result.error, contains('Could not start'));
    });
  });
}
