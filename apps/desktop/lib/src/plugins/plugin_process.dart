/// The small process seam used by [NodePluginHookRunner].
///
/// Production uses [Process.start] via [startPluginProcess]. Tests can
/// implement [PluginProcess] and inject a [PluginProcessLauncher] so crash,
/// timeout and malformed-output paths can be exercised without spawning Node.
library;

import 'dart:io';

/// A running plugin process with only the members the runner needs.
abstract interface class PluginProcess {
  Stream<List<int>> get stdout;
  Stream<List<int>> get stderr;
  Future<int> get exitCode;

  void writeStdin(List<int> data);
  Future<void> closeStdin();
  void kill();
}

/// Starts one plugin process. The launcher is injectable for tests.
typedef PluginProcessLauncher = Future<PluginProcess> Function(
  String executable,
  List<String> arguments, {
  Map<String, String>? environment,
});

/// Start a real OS process and expose it through [PluginProcess].
Future<PluginProcess> startPluginProcess(
  String executable,
  List<String> arguments, {
  Map<String, String>? environment,
}) async {
  final process = await Process.start(
    executable,
    arguments,
    environment: environment,
  );
  return _IoPluginProcess(process);
}

class _IoPluginProcess implements PluginProcess {
  _IoPluginProcess(this._process);

  final Process _process;

  @override
  Stream<List<int>> get stdout => _process.stdout;

  @override
  Stream<List<int>> get stderr => _process.stderr;

  @override
  Future<int> get exitCode => _process.exitCode;

  @override
  void writeStdin(List<int> data) {
    _process.stdin.add(data);
  }

  @override
  Future<void> closeStdin() => _process.stdin.close();

  @override
  void kill() {
    // SIGKILL cannot be caught by a plugin stuck in a synchronous loop.
    try {
      _process.kill(ProcessSignal.sigkill);
    } on Object {
      // The process may already have exited.
    }
  }
}
