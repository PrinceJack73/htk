import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/plugins/hybrid_plugin_hook_runner.dart';
import 'package:htk_desktop/src/plugins/node_plugin_hook_runner.dart';
import 'package:htk_desktop/src/plugins/plugin_hook.dart';

class _FakeRunner extends PluginHookRunner {
  _FakeRunner({this.result = const HookRunResult.success('ok'), this.host});

  HookRunResult result;
  Widget? host;
  int calls = 0;
  HookRunRequest? lastRequest;

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) async {
    calls++;
    lastRequest = request;
    return result;
  }

  @override
  Widget? buildHost(BuildContext context) => host;
}

HookRunRequest _request() => const HookRunRequest(
  id: 'h1',
  hook: 'exchange',
  source: 'async function hook() { return 1; }',
  input: {'hook': 'exchange'},
);

void main() {
  test('falls back to the WebView runner when node is missing', () async {
    final webView = _FakeRunner(result: const HookRunResult.success('webview'));
    final runner = HybridPluginHookRunner(
      nodeRunner: NodePluginHookRunner(nodePath: '/missing/node'),
      webViewRunnerFactory: () => webView,
    );

    expect(runner.usesNode, isFalse);
    expect(runner.kind, PluginHookRunnerKind.webView);

    final result = await runner.run(
      _request(),
      timeout: const Duration(seconds: 1),
    );

    expect(result.output, 'webview');
    expect(webView.calls, 1);
    expect(runner.sandboxLabel, contains('WebView'));
  });

  test('uses the Node runner when the probe succeeds', () async {
    final node = _FakeRunner(result: const HookRunResult.success('node'));
    final webView = _FakeRunner();
    final runner = HybridPluginHookRunner(
      nodeRunner: node,
      webViewRunnerFactory: () => webView,
      probe: () => true,
    );

    expect(runner.usesNode, isTrue);
    expect(runner.kind, PluginHookRunnerKind.nodeProcess);

    final result = await runner.run(
      _request(),
      timeout: const Duration(seconds: 1),
    );

    expect(result.output, 'node');
    expect(node.calls, 1);
    expect(webView.calls, 0);
  });

  testWidgets('fallback WebView host is mounted when active', (tester) async {
    final webView = _FakeRunner(host: const Text('webview-host'));
    final runner = HybridPluginHookRunner(
      nodeRunner: NodePluginHookRunner(nodePath: '/missing/node'),
      webViewRunnerFactory: () => webView,
    );

    await tester.pumpWidget(
      Directionality(
        textDirection: TextDirection.ltr,
        child: Builder(
          builder: (context) => runner.buildHost(context) ?? const SizedBox(),
        ),
      ),
    );

    expect(find.text('webview-host'), findsOneWidget);
  });

  testWidgets('no WebView host is created when Node is active', (tester) async {
    var created = 0;
    final runner = HybridPluginHookRunner(
      nodeRunner: _FakeRunner(),
      webViewRunnerFactory: () {
        created++;
        return _FakeRunner(host: const Text('webview-host'));
      },
      probe: () => true,
    );

    await tester.pumpWidget(
      Directionality(
        textDirection: TextDirection.ltr,
        child: Builder(
          builder: (context) => runner.buildHost(context) ?? const SizedBox(),
        ),
      ),
    );

    expect(created, 0);
    expect(find.text('webview-host'), findsNothing);
  });
}
