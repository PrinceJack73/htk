/// Production entry points for plugin hook execution.
///
/// Call [createPluginHookRunner] at the point where a runner is needed (a
/// dialog opening, or the first API transform). It probes once for Node and
/// `sandbox-exec` and picks the hard process sandbox or the WebView fallback.
library;

import 'hybrid_plugin_hook_runner.dart';
import 'node_plugin_hook_runner.dart';
import 'plugin_hook.dart';

/// Build the default runner: Node process sandbox on macOS when available,
/// WebView harness otherwise.
PluginHookRunner createPluginHookRunner({
  PluginHookRunner? nodeRunner,
  PluginHookRunner Function()? webViewRunnerFactory,
  bool Function()? probe,
}) => HybridPluginHookRunner(
  nodeRunner: nodeRunner,
  webViewRunnerFactory: webViewRunnerFactory,
  probe: probe,
);

/// Short label for Settings without instantiating a WebView.
String defaultPluginSandboxLabel() {
  final node = NodePluginHookRunner();
  return node.available ? node.sandboxLabel : 'WebView best-effort sandbox';
}

/// Detail line for Settings without instantiating a WebView.
String defaultPluginSandboxDetail() {
  final node = NodePluginHookRunner();
  return node.available
      ? node.sandboxDetail
      : 'node or /usr/bin/sandbox-exec was not found, so hooks fall back to '
            'the in-process WebView harness. It blocks network access '
            'best-effort but is not a hard security boundary.';
}
