/// Chooses the hard Node process sandbox when it is available, otherwise the
/// existing WebView harness.
///
/// Selection is a synchronous executable probe so [buildHost] can decide
/// whether a hidden WebView is needed during the first build of a dialog. The
/// probe checks for an executable `node` on `PATH` and `/usr/bin/sandbox-exec`;
/// it does not execute Node. A machine that has both but an unusable Node will
/// surface a normal [HookRunResult.failure] instead of silently switching,
/// because a mid-run fallback would change the isolation guarantee.
library;

import 'package:flutter/widgets.dart';

import 'node_plugin_hook_runner.dart';
import 'plugin_hook.dart';
import 'webview_plugin_hook_runner.dart';

class HybridPluginHookRunner implements PluginHookRunner {
  HybridPluginHookRunner({
    PluginHookRunner? nodeRunner,
    PluginHookRunner Function()? webViewRunnerFactory,
    bool Function()? probe,
  }) : _node = nodeRunner ?? NodePluginHookRunner(),
       _webViewRunnerFactory =
           webViewRunnerFactory ?? WebViewPluginHookRunner.new {
    _useNode =
        probe?.call() ??
        switch (_node) {
          final NodePluginHookRunner runner => runner.available,
          _ => true,
        };
  }

  final PluginHookRunner _node;
  final PluginHookRunner Function() _webViewRunnerFactory;
  late final bool _useNode;
  PluginHookRunner? _webView;
  bool _disposed = false;

  bool get usesNode => _useNode;

  PluginHookRunner? get _fallback {
    if (_useNode) return null;
    return _webView ??= _webViewRunnerFactory();
  }

  PluginHookRunner get _active => _fallback ?? _node;

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) {
    if (_disposed) {
      return Future<HookRunResult>.value(
        const HookRunResult.failure('The plugin runner is closed.'),
      );
    }
    return _active.run(request, timeout: timeout);
  }

  @override
  Widget? buildHost(BuildContext context) => _fallback?.buildHost(context);

  @override
  PluginHookRunnerKind get kind => _useNode
      ? PluginHookRunnerKind.nodeProcess
      : PluginHookRunnerKind.webView;

  @override
  String get sandboxLabel => _useNode
      ? 'Node process sandbox (sandbox-exec)'
      : 'WebView best-effort sandbox';

  @override
  String get sandboxDetail => _useNode
      ? 'Each hook runs in a separate Node process with network access and '
            'file writes denied. Node --permission blocks filesystem, '
            'child-process, worker and addon access, but the process can '
            'still read local files as your user.'
      : 'Node or /usr/bin/sandbox-exec was not found, so hooks use the '
            'in-process WebView harness. Network access is disabled '
            'best-effort; it is not a hard security boundary.';

  @override
  Future<void> dispose() async {
    _disposed = true;
    await _node.dispose();
    await _webView?.dispose();
  }
}
