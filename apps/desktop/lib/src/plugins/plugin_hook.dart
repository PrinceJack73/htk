/// The plugin-hook contract, the redacted exchange input builder and the
/// shared runner seam.
///
/// The same [runPluginHook] seam executes the manual `exchange` hook, the
/// manual `view` hook (whose string output is shown as a local preview), the
/// manual `export` hook (whose text output is previewed and only written to a
/// file after an explicit Save), and opt-in API `request`/`response`
/// transforms (see `plugin_transform.dart`). The API transforms receive real
/// request/response data rather than the redacted capture input below.
///
/// ## Hook contract
///
/// A plugin's source is evaluated inside the bundled WebView harness
/// (`assets/plugins/runner.html`). It must expose either:
///
/// ```js
/// async function hook(input) {
///   return { ok: true, length: input.exchange.response.body.length };
/// }
/// ```
///
/// or assign `window.hook = async (input) => ...`.
///
/// The return value is shown to the user: strings are displayed as-is, other
/// values are JSON-encoded. A `view` hook returns a string, which is rendered
/// in a selectable local-only preview. An `export` hook returns text (Markdown,
/// JSON, CSV, …); it is shown in a selectable preview and saved only when the
/// user explicitly presses Save. Throwing rejects the run and the error is
/// shown.
///
/// ## Input
///
/// The runner receives one bounded, redacted JSON object:
///
/// ```json
/// {
///   "hook": "exchange", // or "view", "export", "request", "response"
///   "exchange": {
///     "id": "...", "time": "14:02:11.084", "method": "POST",
///     "url": "<redacted URL>", "host": "...", "path": "...",
///     "scheme": "https", "protocol": "h2", "status": 200,
///     "durationMs": 118,
///     "request": {"headers": {...}, "headersTruncated": false,
///                 "body": "...", "bodyTruncated": false},
///     "response": {"headers": {...}, "headersTruncated": false,
///                  "body": "...", "bodyTruncated": false}
///   }
/// }
/// ```
///
/// Authorization, Cookie and other credential-shaped header values are
/// replaced with `[redacted]` by the existing share-report helpers. Bodies use
/// the same redaction, are capped at [pluginHookMaxBodyChars], and header
/// values/entries are capped as well. The hook is for inspecting a request,
/// not for forwarding secrets.
///
/// ## Sandbox
///
/// Two runners implement this seam. `NodePluginHookRunner` is the preferred
/// macOS path when `node` is on `PATH` and `/usr/bin/sandbox-exec` exists: each
/// hook runs in a separate Node process under `sandbox-exec` with network and
/// file writes denied, and Node's permission model denies filesystem, child
/// process, worker and native addon access. `WebViewPluginHookRunner` remains
/// the fallback. Its harness is a `file://` asset with a restrictive CSP and
/// no navigation away from itself. Fetch/XHR/WebSocket/EventSource/beacon,
/// importScripts, workers, popups and other subresource/network entry points
/// are disabled best-effort, and the returned output is size-capped. That
/// fallback remains best-effort isolation for user-authored code, not a hard
/// security boundary: the plugin runs in the same document as the harness, can
/// inspect or modify harness globals (including the `HtkPlugins` message
/// channel), and can consume CPU until the runner reloads the page.
///
/// Even the process sandbox is not a complete boundary: the sandbox profile
/// allows local file reads, so a plugin can inspect files readable by the
/// current user unless the profile is tightened further. See
/// `node_plugin_hook_runner.dart` for the exact policy and residual risks.
library;

import 'package:flutter/widgets.dart';

import '../../data/capture_sample.dart';
import '../share/share_report.dart';
import '../ui/capture_actions.dart';
import 'plugin.dart';

/// Maximum characters of each request/response body copied into the input.
const int pluginHookMaxBodyChars = 8 * 1024;

/// Maximum header entries copied from each side.
const int pluginHookMaxHeaders = 100;

/// Maximum characters of each header value after redaction.
const int pluginHookMaxHeaderValueChars = 1024;

/// Maximum characters accepted from one manual run's output.
const int pluginHookMaxOutputChars = 64 * 1024;

/// Maximum characters of the JSON payload sent into the harness.
///
/// Mirrors the harness-side `MAX_INPUT` cap. Bodies and headers are already
/// bounded; this catches a future caller that adds more data to the input map.
const int pluginHookMaxInputChars = 2 * 1024 * 1024;

/// Default time budget for one manual run.
const Duration pluginHookDefaultTimeout = Duration(seconds: 5);

/// Build the bounded input for a manual capture hook.
///
/// [hook] is normally [exchangeHookId], but callers may pass [viewHookId] or
/// [exportHookId] so the harness and the hook see the hook they are running
/// while sharing the same redacted/bounded payload. [requestBody] and
/// [responseBody] are decoded
/// text; callers that cannot load a body pass null and the hook sees an empty
/// string. Content type is read from the matching headers so JSON/form bodies
/// use the established key-by-key redaction.
Map<String, Object?> buildPluginHookInput({
  required CapturedExchange exchange,
  String? requestBody,
  String? responseBody,
  int maxBodyChars = pluginHookMaxBodyChars,
  String hook = exchangeHookId,
}) {
  final requestHeaders = _boundedHeaders(exchange.requestHeaders);
  final responseHeaders = _boundedHeaders(exchange.responseHeaders);
  final redactedUrl = redactUrl(
    capturedUrl(
      host: exchange.host,
      path: exchange.path,
      scheme: exchange.scheme.isEmpty ? null : exchange.scheme,
    ),
  );
  final requestBodyRedacted = redactBody(
    requestBody,
    _header(exchange.requestHeaders, 'content-type'),
    maxChars: maxBodyChars,
  );
  final responseBodyRedacted = redactBody(
    responseBody,
    _header(exchange.responseHeaders, 'content-type'),
    maxChars: maxBodyChars,
  );

  return {
    'hook': hook,
    'exchange': {
      'id': exchange.id,
      'time': exchange.time,
      'method': exchange.method,
      'url': redactedUrl.value,
      'host': exchange.host,
      'path': exchange.path,
      'scheme': exchange.scheme,
      'protocol': exchange.protocol,
      'status': exchange.status,
      'durationMs': exchange.durationMs,
      'request': {
        'headers': requestHeaders.value,
        'headersTruncated': requestHeaders.truncated,
        'body': requestBodyRedacted.text,
        'bodyTruncated': requestBodyRedacted.truncated,
      },
      'response': {
        'headers': responseHeaders.value,
        'headersTruncated': responseHeaders.truncated,
        'body': responseBodyRedacted.text,
        'bodyTruncated': responseBodyRedacted.truncated,
      },
    },
  };
}

class _BoundedHeaders {
  const _BoundedHeaders(this.value, this.truncated);

  final Map<String, String> value;
  final bool truncated;
}

_BoundedHeaders _boundedHeaders(Map<String, String> headers) {
  final redacted = redactHeaders(headers).value;
  final result = <String, String>{};
  var truncated = redacted.length > pluginHookMaxHeaders;
  var index = 0;
  for (final entry in redacted.entries) {
    if (index++ >= pluginHookMaxHeaders) break;
    final value = entry.value.length > pluginHookMaxHeaderValueChars
        ? '${entry.value.substring(0, pluginHookMaxHeaderValueChars)}…'
        : entry.value;
    if (value.length != entry.value.length) truncated = true;
    result[entry.key] = value;
  }
  return _BoundedHeaders(result, truncated);
}

String? _header(Map<String, String> headers, String name) {
  final lower = name.toLowerCase();
  for (final entry in headers.entries) {
    if (entry.key.toLowerCase() == lower) return entry.value;
  }
  return null;
}

/// One invocation sent to a [PluginHookRunner].
class HookRunRequest {
  const HookRunRequest({
    required this.id,
    required this.hook,
    required this.source,
    required this.input,
  });

  /// Monotonic run id used to match the WebView reply.
  final String id;
  final String hook;
  final String source;
  final Map<String, Object?> input;
}

/// The result of one manual run. [error] is null on success.
class HookRunResult {
  const HookRunResult.success(this.output) : error = null, timedOut = false;

  const HookRunResult.failure(this.error, {this.timedOut = false})
    : output = '';

  final String output;
  final String? error;
  final bool timedOut;

  bool get ok => error == null;
}

/// Which isolation strategy a [PluginHookRunner] is using.
enum PluginHookRunnerKind {
  /// A separate Node process restricted by `sandbox-exec` and `--permission`.
  nodeProcess,

  /// The in-process WebView harness (`assets/plugins/runner.html`).
  webView,
}

/// Seam between the Run-plugin dialog and the real sandbox.
///
/// Widget tests inject a fake with no platform channel. [buildHost] optionally
/// returns a widget that must be mounted for the runner to work; the WebView
/// implementation uses a tiny hidden host so the controller is attached while
/// the dialog is open.
abstract class PluginHookRunner {
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  });

  Widget? buildHost(BuildContext context) => null;

  /// The active isolation strategy. Fakes and unknown runners default to the
  /// WebView description because that is the historical fallback.
  PluginHookRunnerKind get kind => PluginHookRunnerKind.webView;

  /// Short label for Settings and the run/view/export dialogs.
  String get sandboxLabel => 'WebView best-effort sandbox';

  /// One-sentence description of what the active sandbox does and does not
  /// guarantee.
  String get sandboxDetail =>
      'In-process browser harness with network access disabled best-effort; '
      'not a hard security boundary.';

  Future<void> dispose() async {}
}

/// Validate the plugin, enforce the timeout, and normalise thrown errors.
Future<HookRunResult> runPluginHook({
  required PluginHookRunner runner,
  required Plugin plugin,
  required Map<String, Object?> input,
  Duration timeout = pluginHookDefaultTimeout,
  String hook = exchangeHookId,
}) async {
  if (!plugin.enabled) {
    return const HookRunResult.failure('This plugin is disabled.');
  }
  if (!plugin.hooks.contains(hook)) {
    return HookRunResult.failure('This plugin does not declare "$hook".');
  }
  if (plugin.source.trim().isEmpty) {
    return const HookRunResult.failure('This plugin has no source.');
  }

  final request = HookRunRequest(
    id: DateTime.now().microsecondsSinceEpoch.toRadixString(36),
    hook: hook,
    source: plugin.source,
    input: input,
  );
  try {
    final result = await runner
        .run(request, timeout: timeout)
        .timeout(
          timeout + const Duration(milliseconds: 250),
          onTimeout: () => HookRunResult.failure(
            'Plugin timed out after ${pluginHookDurationLabel(timeout)}.',
            timedOut: true,
          ),
        );
    return result;
  } on Object catch (error) {
    return HookRunResult.failure('$error');
  }
}

String pluginHookDurationLabel(Duration duration) {
  if (duration.inMilliseconds < 1000) {
    return '${duration.inMilliseconds} ms';
  }
  return '${duration.inSeconds} s';
}
