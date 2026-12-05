/// WebView-backed sandbox for manual plugin runs.
///
/// The page is a bundled Flutter asset (`assets/plugins/runner.html`), so it
/// loads from `file://` with no server and no network access. Each run is sent
/// over `runJavaScript` and answered through the `HtkPlugins` JavaScript
/// channel; the harness owns source evaluation and the `hook(input)` call.
/// Navigation is restricted to the harness asset itself, every run gets a
/// harness-side deadline in addition to the Dart timer, and input/output are
/// capped on both sides. This is best-effort isolation for user-authored code,
/// not a hard security boundary: the hook shares the harness document, so it
/// can inspect or replace harness globals (including the JS channel) and can
/// block its JS thread until the page is reloaded. The CSP and navigation
/// delegate are what stop network, file/subresource loads and page replacement;
/// they are not a process sandbox.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:webview_flutter/webview_flutter.dart';

import 'plugin_hook.dart';

const String pluginRunnerAsset = 'assets/plugins/runner.html';

/// True only for the bundled harness asset.
///
/// A plain `file:` prefix is not enough: a plugin could otherwise replace the
/// page with another local file. Restricting navigation to the known asset
/// keeps the sandbox document on the harness for its whole lifetime.
bool isPluginRunnerAssetUrl(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null || uri.scheme != 'file') return false;
  return uri.path == pluginRunnerAsset ||
      uri.path.endsWith('/$pluginRunnerAsset');
}

class WebViewPluginHookRunner implements PluginHookRunner {
  WebViewPluginHookRunner() {
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..addJavaScriptChannel('HtkPlugins', onMessageReceived: _onMessage)
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) {
            // Allow exactly one main-frame load of the harness (including the
            // reload used to recover from a timed-out synchronous hook).
            // Everything else - links, redirects, about:blank and subframes -
            // is blocked so the page cannot be replaced.
            if (_allowRunnerNavigation &&
                request.isMainFrame &&
                isPluginRunnerAssetUrl(request.url)) {
              _allowRunnerNavigation = false;
              return NavigationDecision.navigate;
            }
            return NavigationDecision.prevent;
          },
          onWebResourceError: (error) {
            if (error.isForMainFrame == true) {
              _failReady('Plugin sandbox failed: ${error.description}');
            }
          },
        ),
      )
      ..loadFlutterAsset(pluginRunnerAsset);
  }

  late final WebViewController _controller;
  final Map<String, _PendingRun> _pending = {};
  Completer<void>? _ready = Completer<void>();
  String? _readyError;
  int _nextId = 0;
  bool _disposed = false;
  bool _allowRunnerNavigation = true;

  @override
  Widget? buildHost(BuildContext context) {
    if (_disposed) return null;
    // Attaching the controller matters on platforms that require a platform
    // view; keeping it 1x1 avoids any visible UI inside the dialog.
    return IgnorePointer(
      child: SizedBox(
        width: 1,
        height: 1,
        child: ClipRect(child: WebViewWidget(controller: _controller)),
      ),
    );
  }

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) async {
    if (_disposed) {
      return const HookRunResult.failure('The plugin runner is closed.');
    }
    if (_pending.isNotEmpty) {
      return const HookRunResult.failure(
        'Another plugin run is already in progress.',
      );
    }

    final id = 'run-${++_nextId}';
    final completer = Completer<HookRunResult>();
    final pending = _PendingRun(
      completer,
      Timer(timeout, () => _onTimeout(id, timeout)),
    );
    _pending[id] = pending;

    try {
      await _ensureReady(timeout);
      if (_disposed) {
        _finish(
          id,
          const HookRunResult.failure('The plugin runner is closed.'),
        );
      } else {
        final inputJson = jsonEncode(request.input);
        if (inputJson.length > pluginHookMaxInputChars) {
          _finish(
            id,
            const HookRunResult.failure(
              'Plugin input is too large for the sandbox.',
            ),
          );
        } else {
          final script =
              'window.runHook('
              '${_jsString(id)},'
              '${_jsString(request.source)},'
              '${_jsString(request.hook)},'
              '${_jsString(inputJson)},'
              '${timeout.inMilliseconds}'
              ');';
          await _controller.runJavaScript(script);
        }
      }
    } on TimeoutException {
      _finish(
        id,
        HookRunResult.failure(
          'Plugin timed out after ${timeout.inSeconds} s.',
          timedOut: true,
        ),
      );
      unawaited(_restart());
    } on Object catch (error) {
      _finish(id, HookRunResult.failure('$error'));
    }
    return completer.future;
  }

  Future<void> _ensureReady(Duration timeout) async {
    final error = _readyError;
    if (error != null) throw StateError(error);
    final ready = _ready;
    if (ready == null || ready.isCompleted) return;
    try {
      await ready.future.timeout(timeout);
    } on TimeoutException {
      throw TimeoutException('Plugin sandbox did not finish loading');
    }
  }

  void _onMessage(JavaScriptMessage message) {
    Object? decoded;
    try {
      decoded = jsonDecode(message.message);
    } on Object {
      return;
    }
    if (decoded is! Map) return;
    switch (decoded['type']) {
      case 'ready':
        if (_ready != null && !_ready!.isCompleted) _ready!.complete();
        break;
      case 'result':
        final id = decoded['id'];
        if (id is! String) return;
        final run = _pending[id];
        if (run == null) return;
        if (decoded['ok'] == true) {
          _finish(
            id,
            HookRunResult.success(_boundedOutput('${decoded['output'] ?? ''}')),
          );
        } else {
          final error = '${decoded['error'] ?? 'Plugin failed.'}';
          _finish(
            id,
            HookRunResult.failure(error.isEmpty ? 'Plugin failed.' : error),
          );
        }
        break;
    }
  }

  String _boundedOutput(String output) {
    if (output.length <= pluginHookMaxOutputChars) return output;
    return '${output.substring(0, pluginHookMaxOutputChars)}\n'
        '… [output truncated at ${pluginHookMaxOutputChars ~/ 1024} KiB]';
  }

  void _onTimeout(String id, Duration timeout) {
    _finish(
      id,
      HookRunResult.failure(
        'Plugin timed out after ${timeout.inSeconds} s.',
        timedOut: true,
      ),
    );
    // A synchronous infinite loop blocks the page's JS thread; reloading gives
    // the next manual run a clean sandbox.
    unawaited(_restart());
  }

  /// Complete the run once, cancel its timer and forget it.
  void _finish(String id, HookRunResult result) {
    final run = _pending.remove(id);
    if (run == null) return;
    run.timer.cancel();
    if (!run.completer.isCompleted) run.completer.complete(result);
  }

  Future<void> _restart() async {
    if (_disposed) return;
    for (final id in _pending.keys.toList()) {
      _finish(
        id,
        const HookRunResult.failure('The plugin sandbox was restarted.'),
      );
    }
    _readyError = null;
    _ready = Completer<void>();
    _allowRunnerNavigation = true;
    try {
      await _controller.loadFlutterAsset(pluginRunnerAsset);
    } on Object catch (error) {
      _failReady('$error');
    }
  }

  void _failReady(String message) {
    debugPrint('Plugin runner: $message');
    _readyError = message;
    final ready = _ready;
    if (ready != null && !ready.isCompleted) {
      // Complete normally; [_ensureReady] checks [_readyError] and throws a
      // plain StateError. Completing with an error here would be unhandled
      // until the user actually starts a run.
      ready.complete();
    }
    for (final id in _pending.keys.toList()) {
      _finish(id, HookRunResult.failure(message));
    }
  }

  static String _jsString(String value) => jsonEncode(value);

  @override
  Future<void> dispose() async {
    _disposed = true;
    for (final id in _pending.keys.toList()) {
      _finish(id, const HookRunResult.failure('The plugin runner was closed.'));
    }
    _ready = null;
  }
}

class _PendingRun {
  _PendingRun(this.completer, this.timer);

  final Completer<HookRunResult> completer;
  final Timer timer;
}
