/// Hard process sandbox for plugin hooks on macOS.
///
/// Each hook run starts one short-lived Node process:
///
/// ```text
/// /usr/bin/sandbox-exec -p <profile> <node> --permission -e <fixed harness>
/// ```
///
/// The plugin source, hook id and already-bounded input are sent as one JSON
/// document over stdin. The harness evaluates the source in a fresh async
/// function, calls `hook(input)` or `window.hook(input)`, and writes exactly
/// one JSON reply to stdout. The plugin never sees a temporary file and its
/// source never appears on the command line (so it cannot be read from `ps`).
///
/// ## Isolation
///
/// * `sandbox-exec` denies network access, process forking and file writes.
///   The profile allows file reads because Node must load its own binary and
///   system libraries, and tightening that to individual paths would make the
///   runner depend on how Node was installed. **Residual risk:** the process
///   can read files readable by the current user, including local
///   configuration and data, unless the profile is narrowed further.
/// * `--permission` denies filesystem access, child processes, worker threads
///   and native addons at the Node API level. Node documents the permission
///   model as a guardrail rather than a security boundary, so a Node/V8 escape
///   could bypass it; the OS sandbox above is what stops network and writes.
/// * The process starts with a minimal environment, so application secrets in
///   the parent environment (tokens, API keys) are not inherited.
/// * `require`, `module`, `exports`, `__filename` and `__dirname` are removed
///   before user code runs.
/// * User `console.log`/`process.stdout.write` output is discarded so it
///   cannot forge the harness protocol. A plugin can still call `process.exit`
///   or corrupt its own output; that becomes a normal failure.
/// * The parent enforces a wall-clock timeout and kills the process with
///   SIGKILL, so a synchronous infinite loop cannot wedge the app. The harness
///   also races an async deadline for cooperative cases.
/// * Input and output are capped on both sides, and the parent stops reading
///   and fails the run if stdout exceeds the protocol budget.
///
/// This is still local user-authored code running as the user. A malicious
/// plugin is not contained as strongly as a separate OS user or VM would be.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'plugin_hook.dart';
import 'plugin_process.dart';

/// Default location of the macOS Seatbelt launcher.
const String pluginNodeSandboxExecPath = '/usr/bin/sandbox-exec';

/// Hard cap on the whole stdin JSON document (source + input).
const int pluginNodeMaxStdinBytes = 4 * 1024 * 1024;

/// Hard cap on the raw stdout protocol document.
///
/// The harness caps hook output at [pluginHookMaxOutputChars] characters, but
/// JSON escaping and multi-byte UTF-8 can make the wire form larger. This
/// leaves generous headroom while still bounding what an escaped child can
/// write.
const int pluginNodeMaxStdoutBytes = 1024 * 1024;

/// Hard cap on plugin source characters.
const int pluginNodeMaxSourceChars = 1024 * 1024;

/// How much stderr is kept for diagnostics.
const int pluginNodeMaxStderrBytes = 16 * 1024;

/// Minimal environment for the child. Nothing sensitive is inherited.
const Map<String, String> pluginNodeEnvironment = {
  'PATH': '/usr/bin:/bin:/usr/sbin:/sbin',
};

/// Seatbelt profile for the plugin process.
///
/// `file-read*` is intentionally broad: Node has to map its own executable and
/// system libraries, and the binary location varies with the user's installer.
/// Writes, process forking and all network operations are denied. See the
/// library docs for the residual read risk.
const String pluginNodeSandboxProfile = '''
(version 1)
(deny default)
(allow process-exec)
(allow sysctl-read)
(allow mach-lookup)
(allow file-read*)
(deny file-write*)
(deny network*)
''';

/// Fixed harness passed with `node -e`.
///
/// Keep `MAX_OUTPUT`, `MAX_INPUT` and `MAX_TIME` in step with the Dart caps in
/// `plugin_hook.dart`. The source is supplied over stdin, never interpolated
/// into this string.
const String pluginNodeHarness = r'''
'use strict';
const MAX_OUTPUT = 64 * 1024;
const MAX_INPUT = 2 * 1024 * 1024;
const MAX_SOURCE = 1024 * 1024;
const MAX_TIME = 5 * 1000;
const MAX_STDIN = MAX_INPUT + MAX_SOURCE + 64 * 1024;
const writeStdout = process.stdout.write.bind(process.stdout);
let finished = false;
function finish(message) {
  if (finished) return;
  finished = true;
  const text = JSON.stringify(message);
  writeStdout(text, () => process.exit(0));
  const timer = setTimeout(() => process.exit(0), 1000);
  timer.unref();
}
function fail(message) {
  finish({ ok: false, error: String(message) });
}
function serialize(value) {
  let text;
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch (_) {
      text = String(value);
    }
  }
  if (typeof text !== 'string') text = String(text);
  if (text.length > MAX_OUTPUT) {
    text = text.slice(0, MAX_OUTPUT) +
      '\n… [output truncated at ' + (MAX_OUTPUT / 1024) + ' KiB]';
  }
  return text;
}
const chunks = [];
let total = 0;
let tooLarge = false;
process.stdin.on('data', (chunk) => {
  if (tooLarge) return;
  total += chunk.length;
  if (total > MAX_STDIN) {
    tooLarge = true;
    chunks.length = 0;
    return;
  }
  chunks.push(chunk);
});
process.stdin.on('end', () => {
  if (tooLarge) {
    fail('Plugin input is too large.');
    return;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (_) {
    fail('Plugin input is not valid JSON.');
    return;
  }
  if (!payload || typeof payload !== 'object') {
    fail('Plugin input must be a JSON object.');
    return;
  }
  const source = payload.source;
  const hookId = payload.hook;
  const input = payload.input;
  if (typeof source !== 'string' || source.length > MAX_SOURCE) {
    fail('Plugin source is missing or too large.');
    return;
  }
  if (typeof hookId !== 'string' || hookId.length === 0) {
    fail('Plugin hook id is missing.');
    return;
  }
  if (!input || typeof input !== 'object') {
    fail('Plugin input is missing.');
    return;
  }
  let inputText;
  try {
    inputText = JSON.stringify(input);
  } catch (_) {
    fail('Plugin input is not JSON-serializable.');
    return;
  }
  if (inputText.length > MAX_INPUT) {
    fail('Plugin input is too large.');
    return;
  }

  let budget = Number(payload.timeoutMs);
  if (!Number.isFinite(budget) || budget <= 0) budget = MAX_TIME;
  budget = Math.min(budget, MAX_TIME);

  let timer;
  (async () => {
    try {
      // Keep user logging away from the protocol stream. The harness writes
      // its one JSON reply through the saved reference above.
      process.stdout.write = function () { return true; };
      try { delete globalThis.require; } catch (_) {}
      try { delete globalThis.module; } catch (_) {}
      try { delete globalThis.exports; } catch (_) {}
      try { delete globalThis.__filename; } catch (_) {}
      try { delete globalThis.__dirname; } catch (_) {}
      globalThis.window = globalThis;

      const AsyncFunction =
        Object.getPrototypeOf(async function () {}).constructor;
      let factory;
      try {
        factory = new AsyncFunction(
          'require',
          'module',
          'exports',
          '__filename',
          '__dirname',
          '"use strict";\n' + source +
            '\n; return typeof hook === "function" ? hook : ' +
            '(typeof window !== "undefined" && ' +
            'typeof window.hook === "function" ? window.hook : null);' +
            '\n//# sourceURL=htk-plugin-' + hookId + '.js'
        );
      } catch (error) {
        fail('Plugin source failed to parse: ' + error);
        return;
      }
      let hook;
      try {
        hook = await factory(
          undefined, undefined, undefined, undefined, undefined
        );
      } catch (error) {
        fail(error && error.stack ? String(error.stack) : String(error));
        return;
      }
      if (typeof hook !== 'function') {
        fail(
          'Plugin must define async function hook(input) ' +
          'or assign window.hook = async (input) => ...'
        );
        return;
      }
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(
            'Plugin timed out after ' + (budget / 1000) + ' s.'
          ));
        }, budget);
      });
      const output = await Promise.race([
        Promise.resolve().then(() => hook(input)),
        deadline,
      ]);
      finish({ ok: true, output: serialize(output) });
    } catch (error) {
      if (error && error.stack) fail(String(error.stack));
      else if (error && error.message) fail(String(error.message));
      else fail(String(error));
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();
});
process.stdin.resume();
''';

/// True when [path] exists and is executable by the current user.
bool isExecutableFile(String path) {
  if (FileSystemEntity.typeSync(path) != FileSystemEntityType.file) {
    return false;
  }
  if (Platform.isWindows) return true;
  final stat = FileStat.statSync(path);
  // Any execute bit: owner (0o100), group (0o010) or other (0o001).
  return (stat.mode & 0x49) != 0;
}

/// Resolve `node` from `PATH`, skipping missing or non-executable entries.
///
/// A GUI-launched macOS app may have a shorter `PATH` than a terminal. Callers
/// can pass [environment] or an explicit node path for tests and non-default
/// installations.
String? resolvePluginNodePath({Map<String, String>? environment}) {
  final pathValue = (environment ?? Platform.environment)['PATH'];
  if (pathValue == null || pathValue.isEmpty) return null;
  final separator = Platform.isWindows ? ';' : ':';
  final executable = Platform.isWindows ? 'node.exe' : 'node';
  for (final directory in pathValue.split(separator)) {
    if (directory.isEmpty) continue;
    final candidate = '$directory${Platform.pathSeparator}$executable';
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/// Runs one plugin hook in a separate sandboxed Node process.
class NodePluginHookRunner extends PluginHookRunner {
  NodePluginHookRunner({
    String? nodePath,
    String? sandboxExecPath,
    PluginProcessLauncher? processLauncher,
    String? profile,
    String? harness,
    this.availabilityOverride,
  }) : _nodePath = nodePath ?? resolvePluginNodePath(),
       _sandboxExecPath = sandboxExecPath ?? pluginNodeSandboxExecPath,
       _launcher = processLauncher ?? startPluginProcess,
       _profile = profile ?? pluginNodeSandboxProfile,
       _harness = harness ?? pluginNodeHarness;

  final String? _nodePath;
  final String _sandboxExecPath;
  final PluginProcessLauncher _launcher;
  final String _profile;
  final String _harness;

  /// Overrides the executable probe. Tests use this with a fake launcher.
  final bool? availabilityOverride;

  final Set<_ActiveProcess> _active = {};
  bool _disposed = false;

  /// Resolved node executable, or null when it was not found on `PATH`.
  String? get nodePath => _nodePath;

  /// Whether both executables needed for the process sandbox are present.
  bool get available =>
      availabilityOverride ??
      (_nodePath != null &&
          isExecutableFile(_nodePath) &&
          isExecutableFile(_sandboxExecPath));

  @override
  PluginHookRunnerKind get kind => PluginHookRunnerKind.nodeProcess;

  @override
  String get sandboxLabel => 'Node process sandbox (sandbox-exec)';

  @override
  String get sandboxDetail =>
      'Each hook runs in a separate Node process with network access and file '
      'writes denied. Node --permission blocks filesystem, child-process, '
      'worker and addon access, but the process can still read local files as '
      'your user.';

  @override
  Future<HookRunResult> run(
    HookRunRequest request, {
    required Duration timeout,
  }) async {
    if (_disposed) {
      return const HookRunResult.failure('The plugin runner is closed.');
    }
    if (!available) {
      return const HookRunResult.failure(
        'The Node plugin sandbox is unavailable: install node on PATH and '
        'ensure /usr/bin/sandbox-exec exists.',
      );
    }
    if (request.source.length > pluginNodeMaxSourceChars) {
      return const HookRunResult.failure('Plugin source is too large.');
    }

    String inputJson;
    String payload;
    try {
      inputJson = jsonEncode(request.input);
      payload = jsonEncode({
        'source': request.source,
        'hook': request.hook,
        'input': request.input,
        'timeoutMs': timeout.inMilliseconds,
      });
    } on Object catch (error) {
      return HookRunResult.failure(
        'Plugin input is not JSON-serializable: $error',
      );
    }
    if (inputJson.length > pluginHookMaxInputChars) {
      return const HookRunResult.failure(
        'Plugin input is too large for the sandbox.',
      );
    }

    final payloadBytes = utf8.encode(payload);
    if (payloadBytes.length > pluginNodeMaxStdinBytes) {
      return const HookRunResult.failure(
        'Plugin input is too large for the sandbox.',
      );
    }

    final arguments = [
      '-p',
      _profile,
      _nodePath!,
      '--permission',
      '-e',
      _harness,
    ];
    PluginProcess process;
    try {
      process = await _launcher(
        _sandboxExecPath,
        arguments,
        environment: pluginNodeEnvironment,
      );
    } on Object catch (error) {
      return HookRunResult.failure(
        'Could not start the plugin process: $error',
      );
    }

    final active = _ActiveProcess(process);
    _active.add(active);
    final completer = Completer<HookRunResult>();
    var done = false;
    late final Timer timer;

    void finish(HookRunResult result, {bool kill = false}) {
      if (done) return;
      done = true;
      timer.cancel();
      if (kill) active.kill();
      if (!completer.isCompleted) completer.complete(result);
    }

    timer = Timer(timeout, () {
      finish(
        HookRunResult.failure(
          'Plugin timed out after ${pluginHookDurationLabel(timeout)}.',
          timedOut: true,
        ),
        kill: true,
      );
    });

    final stdout = BytesBuilder(copy: false);
    var stdoutBytes = 0;
    final stderrTail = _ByteTail(pluginNodeMaxStderrBytes);
    final stdoutDone = Completer<void>();
    final stderrDone = Completer<void>();

    active.stdout.listen(
      (chunk) {
        if (done) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > pluginNodeMaxStdoutBytes) {
          finish(
            const HookRunResult.failure(
              'Plugin produced too much output for the sandbox.',
            ),
            kill: true,
          );
          return;
        }
        stdout.add(chunk);
      },
      onError: (Object error) {
        finish(
          HookRunResult.failure('Could not read plugin output: $error'),
          kill: true,
        );
      },
      onDone: () {
        if (!stdoutDone.isCompleted) stdoutDone.complete();
      },
    );
    active.stderr.listen(
      stderrTail.add,
      onError: (Object _) {},
      onDone: () {
        if (!stderrDone.isCompleted) stderrDone.complete();
      },
    );

    unawaited(() async {
      int code;
      try {
        code = await active.exitCode;
      } on Object catch (error) {
        _active.remove(active);
        finish(HookRunResult.failure('Plugin process failed: $error'));
        return;
      }
      try {
        await Future.wait([stdoutDone.future, stderrDone.future])
            .timeout(const Duration(seconds: 2));
      } on Object {
        // The exit code is still authoritative; a stuck pipe is handled by
        // the timer and kill path.
      }
      _active.remove(active);
      if (done) return;
      timer.cancel();
      if (code != 0) {
        finish(HookRunResult.failure(_exitMessage(code, stderrTail)));
        return;
      }
      final text = utf8.decode(stdout.takeBytes(), allowMalformed: true);
      finish(_parseReply(text, stderrTail));
    }());

    try {
      active.writeStdin(payloadBytes);
    } on Object catch (error) {
      finish(
        HookRunResult.failure('Could not send input to the plugin: $error'),
        kill: true,
      );
    }
    // Do not await the stdin close: a plugin that never reads stdin must still
    // be bounded by the timer/kill path above, not by pipe backpressure.
    unawaited(() async {
      try {
        await active.closeStdin();
      } on Object catch (error) {
        finish(
          HookRunResult.failure('Could not send input to the plugin: $error'),
          kill: true,
        );
      }
    }());

    return completer.future;
  }

  HookRunResult _parseReply(String text, _ByteTail stderrTail) {
    Object? decoded;
    try {
      decoded = jsonDecode(text);
    } on Object {
      return HookRunResult.failure(
        'Plugin process returned invalid output.${_stderrSuffix(stderrTail)}',
      );
    }
    if (decoded is! Map) {
      return HookRunResult.failure(
        'Plugin process returned invalid output.${_stderrSuffix(stderrTail)}',
      );
    }
    if (decoded['ok'] == true) {
      final output = decoded['output'];
      if (output is! String) {
        return HookRunResult.failure(
          'Plugin process returned invalid output.${_stderrSuffix(stderrTail)}',
        );
      }
      return HookRunResult.success(_boundedOutput(output));
    }
    final error = decoded['error'];
    if (error is String && error.trim().isNotEmpty) {
      return HookRunResult.failure(error);
    }
    return const HookRunResult.failure('Plugin failed.');
  }

  String _exitMessage(int code, _ByteTail stderrTail) {
    final suffix = _stderrSuffix(stderrTail);
    if (code < 0) {
      return 'Plugin process was terminated by signal ${-code}.$suffix';
    }
    return 'Plugin process exited with code $code.$suffix';
  }

  String _stderrSuffix(_ByteTail tail) {
    final text = tail.text;
    if (text.isEmpty) return '';
    return '\n$text';
  }

  String _boundedOutput(String output) {
    if (output.length <= pluginHookMaxOutputChars) return output;
    return '${output.substring(0, pluginHookMaxOutputChars)}\n'
        '… [output truncated at ${pluginHookMaxOutputChars ~/ 1024} KiB]';
  }

  @override
  Future<void> dispose() async {
    _disposed = true;
    for (final active in _active.toList()) {
      active.kill();
    }
    _active.clear();
  }
}

class _ActiveProcess {
  _ActiveProcess(this._process);

  final PluginProcess _process;
  bool _killed = false;

  Stream<List<int>> get stdout => _process.stdout;
  Stream<List<int>> get stderr => _process.stderr;
  Future<int> get exitCode => _process.exitCode;
  void writeStdin(List<int> data) => _process.writeStdin(data);
  Future<void> closeStdin() => _process.closeStdin();

  void kill() {
    if (_killed) return;
    _killed = true;
    _process.kill();
  }
}

class _ByteTail {
  _ByteTail(this.maxBytes);

  final int maxBytes;
  final List<int> _bytes = [];

  void add(List<int> chunk) {
    _bytes.addAll(chunk);
    if (_bytes.length > maxBytes) {
      _bytes.removeRange(0, _bytes.length - maxBytes);
    }
  }

  String get text => utf8.decode(_bytes, allowMalformed: true).trim();
}
