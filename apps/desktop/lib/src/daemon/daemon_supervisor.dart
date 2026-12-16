/// Supervise the HTK daemon for the self-contained desktop app.
///
/// The release app ships `htk` inside its bundle at
/// `Contents/Resources/bin/htk` (see the packaging contract). On startup the
/// supervisor prefers that binary, falls back to the usual developer install
/// locations, and owns the process it starts so quitting the app stops it.
///
/// Ownership is the central rule: an already-running daemon is reused and
/// never killed by the app, because the user may have started it themselves.
library;

import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';

import '../diagnostics/app_log.dart';
import '../platform/platform_paths.dart';
import 'daemon_launcher.dart';

/// Where the bundled daemon lives inside a macOS app bundle, relative to the
/// executable's `Contents/MacOS/<exe>` directory. On Windows the bundled
/// `htk.exe` sits beside the runner executable.
const String bundledDaemonRelativePath = '../Resources/bin/htk';

bool _isWindowsExecutablePath(String path) {
  if (path.contains(r'\') || RegExp(r'^[A-Za-z]:[/\\]').hasMatch(path)) {
    return true;
  }
  return Platform.isWindows &&
      path.toLowerCase().endsWith('.exe') &&
      !path.contains('/Contents/MacOS/');
}

/// Result of [DaemonSupervisor.ensureRunning].
class DaemonStartResult {
  const DaemonStartResult({
    required this.started,
    required this.message,
    this.owned = false,
  });

  final bool started;

  /// True when this app spawned the daemon (and will stop it on exit).
  final bool owned;
  final String message;
}

/// Result of [DaemonSupervisor.restart].
///
/// [external] is true when a daemon this app does not own is already listening:
/// restart never kills it, and the message explains how to recover.
class DaemonRestartResult {
  const DaemonRestartResult({
    required this.restarted,
    required this.message,
    this.owned = false,
    this.external = false,
  });

  final bool restarted;
  final bool owned;
  final bool external;
  final String message;
}

enum DaemonOwnership { none, external, owned }

enum DaemonSupervisorPhase {
  idle,
  starting,
  runningOwned,
  runningExternal,
  failed,
  stopped,
}

/// The bundled daemon path for an app executable, or null when the executable
/// is not laid out like an installed bundle (e.g. `flutter test`).
///
/// macOS: `.../Contents/MacOS/htk_desktop` → `.../Contents/Resources/bin/htk`.
/// Windows: `<install dir>\htk_desktop.exe` → `<install dir>\htk.exe`.
String? bundledDaemonBinary(String resolvedExecutable) {
  // Check the macOS bundle layout first: tests on Windows build macOS-style
  // paths under a Windows temp directory, which contain backslashes.
  const marker = '/Contents/MacOS/';
  final index = resolvedExecutable.indexOf(marker);
  if (index > 0) {
    final bundle = resolvedExecutable.substring(0, index);
    return '$bundle/Contents/Resources/bin/htk';
  }
  if (_isWindowsExecutablePath(resolvedExecutable)) {
    final normalized = resolvedExecutable.replaceAll(r'\', '/');
    final slash = normalized.lastIndexOf('/');
    if (slash <= 0) return null;
    final directory = normalized
        .substring(0, slash)
        .replaceAll('/', Platform.pathSeparator);
    return '$directory${Platform.pathSeparator}htk.exe';
  }
  return null;
}

/// Bundle first, then `HTK_BIN` and the developer install locations.
List<String> daemonBinarySearchPath({
  required String resolvedExecutable,
  Map<String, String>? environment,
  String? home,
}) {
  final candidates = <String>[
    ?bundledDaemonBinary(resolvedExecutable),
    ...daemonBinaryCandidates(environment: environment, home: home),
  ];
  return candidates.toSet().toList(growable: false);
}

/// Resolve the first existing daemon binary in [daemonBinarySearchPath].
String? resolveDaemonBinary({
  required String resolvedExecutable,
  Map<String, String>? environment,
  String? home,
}) {
  for (final candidate in daemonBinarySearchPath(
    resolvedExecutable: resolvedExecutable,
    environment: environment,
    home: home,
  )) {
    if (File(candidate).existsSync()) return candidate;
  }
  return null;
}

typedef DaemonProcessStarter = Future<Process> Function(
  String executable,
  List<String> arguments,
);
typedef DaemonPortProbe = Future<bool> Function(String host, int port);
typedef DaemonProcessRunner = Future<ProcessResult> Function(
  String executable,
  List<String> arguments,
);

/// Starts, watches and stops the daemon process this app launched.
///
/// [ChangeNotifier] so the UI can follow [phase] and [restartCount].
class DaemonSupervisor extends ChangeNotifier {
  DaemonSupervisor({
    String? resolvedExecutable,
    Map<String, String>? environment,
    String? home,
    DaemonProcessStarter? startProcess,
    DaemonPortProbe? probePort,
    DaemonProcessRunner? runProcess,
    String? logPath,
    this.readinessTimeout = const Duration(seconds: 10),
    this.readinessPollInterval = const Duration(milliseconds: 150),
    this.stopTimeout = const Duration(seconds: 4),
    this.retryBaseDelay = const Duration(seconds: 1),
    this.maxRestarts = 5,
  }) : _environment = environment ?? Platform.environment,
       _resolvedExecutable = resolvedExecutable ?? Platform.resolvedExecutable,
       _home = home ?? homeDirectoryFrom(environment ?? Platform.environment),
       _startProcess =
           startProcess ??
           ((executable, arguments) =>
               Process.start(executable, arguments, runInShell: false)),
       _probePort = probePort ?? daemonPortOpen,
       _runProcess =
           runProcess ??
           ((executable, arguments) => Process.run(executable, arguments)),
       _logPath = logPath ?? _defaultLogPath(home, environment);

  static String _defaultLogPath(
    String? home,
    Map<String, String>? environment,
  ) {
    final resolved =
        home ?? homeDirectoryFrom(environment ?? Platform.environment);
    final separator = Platform.pathSeparator;
    if (resolved == null || resolved.isEmpty) {
      return 'htk-daemon.managed.log';
    }
    return '$resolved$separator.htk${separator}daemon.managed.log';
  }

  final Duration readinessTimeout;
  final Duration readinessPollInterval;
  final Duration stopTimeout;
  final Duration retryBaseDelay;
  final int maxRestarts;

  final Map<String, String> _environment;
  final String _resolvedExecutable;
  final String? _home;
  final DaemonProcessStarter _startProcess;
  final DaemonPortProbe _probePort;
  final DaemonProcessRunner _runProcess;
  final String _logPath;

  Process? _process;
  IOSink? _logSink;
  Future<void>? _logClosing;
  Timer? _restartTimer;
  Future<DaemonStartResult>? _inFlight;
  final Map<Process, int> _exitCodes = Map<Process, int>.identity();

  String? _host;
  int? _port;
  String? _binaryPath;
  int? _pid;
  int _restartCount = 0;
  bool _stopping = false;
  bool _disposed = false;
  String? _lastError;
  DaemonSupervisorPhase _phase = DaemonSupervisorPhase.idle;
  String? _daemonVersion;

  DaemonSupervisorPhase get phase => _phase;
  bool get running =>
      _phase == DaemonSupervisorPhase.runningOwned ||
      _phase == DaemonSupervisorPhase.runningExternal;

  /// True while an [ensureRunning] attempt is still in flight, including the
  /// initial probe before the phase moves to `starting`.
  bool get starting => _inFlight != null;

  /// True when this supervisor started the current daemon process.
  bool get owned => _process != null;

  DaemonOwnership get ownership => _process != null
      ? DaemonOwnership.owned
      : _phase == DaemonSupervisorPhase.runningExternal
      ? DaemonOwnership.external
      : DaemonOwnership.none;

  int? get pid => _pid;
  int get restartCount => _restartCount;
  String? get binaryPath => _binaryPath;
  String? get lastError => _lastError;
  String? get host => _host;
  int? get port => _port;

  /// `~/.htk/daemon.managed.log` unless overridden.
  String get logPath => _logPath;

  /// Start (or adopt) a daemon on `host:port`.
  ///
  /// Reuses anything already listening, so repeated calls are cheap and safe.
  /// Concurrent calls share one attempt.
  Future<DaemonStartResult> ensureRunning({String? host, int? port}) {
    final resolvedHost =
        host ?? _host ?? _environment['HTK_DAEMON_HOST'] ?? '127.0.0.1';
    final resolvedPort =
        port ??
        _port ??
        int.tryParse(_environment['HTK_DAEMON_PORT'] ?? '') ??
        8090;
    _host = resolvedHost;
    _port = resolvedPort;

    final pending = _inFlight;
    if (pending != null) return pending;
    final future = _ensure(resolvedHost, resolvedPort).whenComplete(() {
      _inFlight = null;
    });
    _inFlight = future;
    return future;
  }

  Future<DaemonStartResult> _ensure(String host, int port) async {
    if (_disposed) {
      return const DaemonStartResult(
        started: false,
        message: 'The daemon supervisor is shut down.',
      );
    }

    // A managed process may still be coming up (or a restart is in flight).
    final existing = _process;
    if (existing != null) {
      if (await _waitUntilReady(existing, host, port)) {
        _phase = DaemonSupervisorPhase.runningOwned;
        _lastError = null;
        _notify();
        return DaemonStartResult(
          started: true,
          owned: true,
          message: 'Managed daemon is listening on $host:$port.',
        );
      }
      // Owned but unresponsive: replace it rather than stacking processes.
      await _terminate(existing);
      if (identical(_process, existing)) {
        _process = null;
        _pid = null;
      }
    }

    if (await _probe(host, port)) {
      _phase = DaemonSupervisorPhase.runningExternal;
      _lastError = null;
      _notify();
      return DaemonStartResult(
        started: true,
        message: 'A daemon is already listening on $host:$port.',
      );
    }

    final binary = _binaryPath ??= resolveDaemonBinary(
      resolvedExecutable: _resolvedExecutable,
      environment: _environment,
      home: _home,
    );
    if (binary == null) {
      _phase = DaemonSupervisorPhase.failed;
      _lastError =
          'Could not find the htk binary. This build may be a development '
          'build without a bundled daemon, or the bundled file was removed. '
          'Set HTK_BIN, install htk, or start `htk daemon --grpc $host:$port` '
          'yourself.';
      appendAppLog(_lastError!);
      _notify();
      return DaemonStartResult(started: false, message: _lastError!);
    }

    _phase = DaemonSupervisorPhase.starting;
    _notify();

    final Process process;
    try {
      process = await _startProcess(binary, [
        'daemon',
        '--grpc',
        '$host:$port',
      ]);
    } catch (exception) {
      _phase = DaemonSupervisorPhase.failed;
      _lastError = 'Could not start $binary: $exception';
      appendAppLog(_lastError!);
      _notify();
      return DaemonStartResult(started: false, message: _lastError!);
    }

    _process = process;
    _pid = process.pid;
    await _attachLog(process);

    // Record the exit code even while we are still waiting for readiness, so a
    // daemon that dies immediately is reported instead of timing out.
    unawaited(
      process.exitCode
          .then((code) {
            _exitCodes[process] = code;
          })
          .catchError((Object _) {}),
    );

    final ready = await _waitUntilReady(process, host, port);
    if (!ready) {
      final code = _exitCodes[process];
      final detail = code == null
          ? 'nothing is listening on $host:$port after '
                '${readinessTimeout.inSeconds}s'
          : 'the process exited with code $code';
      await _terminate(process);
      if (identical(_process, process)) {
        _process = null;
        _pid = null;
      }
      unawaited(_closeLog());
      _phase = DaemonSupervisorPhase.failed;
      _lastError =
          'Started $binary, but $detail. Check $_logPath or run it in a '
          'terminal.';
      _notify();
      return DaemonStartResult(started: false, message: _lastError!);
    }

    _lastError = null;
    _phase = DaemonSupervisorPhase.runningOwned;
    _watchForCrash(process, host, port);
    _notify();
    return DaemonStartResult(
      started: true,
      owned: true,
      message: 'Started bundled daemon $binary on $host:$port.',
    );
  }

  Future<bool> _probe(String host, int port) async {
    try {
      return await _probePort(host, port);
    } catch (_) {
      return false;
    }
  }

  Future<bool> _waitUntilReady(Process process, String host, int port) async {
    final deadline = DateTime.now().add(readinessTimeout);
    while (DateTime.now().isBefore(deadline)) {
      if (_exitCodes.containsKey(process)) return false;
      if (await _probe(host, port)) return true;
      await Future<void>.delayed(readinessPollInterval);
    }
    return false;
  }

  void _watchForCrash(Process process, String host, int port) {
    unawaited(
      process.exitCode
          .then((code) {
            _exitCodes[process] = code;
            if (!identical(_process, process)) return;
            _process = null;
            _pid = null;
            unawaited(_closeLog());
            if (_disposed) return;
            if (_stopping) {
              _stopping = false;
              _phase = DaemonSupervisorPhase.stopped;
              _notify();
              return;
            }
            if (_restartCount >= maxRestarts) {
              _phase = DaemonSupervisorPhase.failed;
              _lastError =
                  'The daemon exited with code $code and restarted $maxRestarts '
                  'times; giving up. Check $_logPath.';
              _notify();
              return;
            }
            _restartCount++;
            _phase = DaemonSupervisorPhase.starting;
            _notify();
            final backoff =
                retryBaseDelay * (1 << math.min(_restartCount - 1, 4));
            _restartTimer?.cancel();
            _restartTimer = Timer(backoff, () {
              if (_disposed) return;
              // Through ensureRunning so a user-initiated attempt in the same
              // window shares this one instead of spawning a second daemon.
              unawaited(ensureRunning(host: host, port: port));
            });
          })
          .catchError((Object _) {}),
    );
  }

  /// Stop the daemon only when this app started it.
  ///
  /// A user-managed daemon keeps running. Returns whether a process was owned
  /// and signalled.
  Future<bool> stopOwned() async {
    final pendingRestart = _restartTimer != null;
    _restartTimer?.cancel();
    _restartTimer = null;
    final process = _process;
    if (process == null) {
      // A crash restart may be scheduled with no live process; cancelling it
      // above is what keeps a quitting app from spawning a stray daemon.
      if (pendingRestart) {
        _phase = DaemonSupervisorPhase.stopped;
        _notify();
      }
      return false;
    }
    _stopping = true;
    final stopped = await _terminate(process);
    if (identical(_process, process)) {
      _process = null;
      _pid = null;
    }
    _stopping = false;
    await _closeLog();
    _phase = DaemonSupervisorPhase.stopped;
    _notify();
    return stopped;
  }

  /// Restart the daemon only when this app owns it.
  ///
  /// A user-started (external) daemon is never signalled: the result has
  /// [DaemonRestartResult.external] set and a message telling the user to restart
  /// it themselves. A pending start attempt is awaited first so a manual restart
  /// cannot race the cold-start path into spawning two processes.
  Future<DaemonRestartResult> restart({String? host, int? port}) async {
    final pending = _inFlight;
    if (pending != null) await pending;
    if (_disposed) {
      return const DaemonRestartResult(
        restarted: false,
        message: 'The daemon supervisor is shut down.',
      );
    }

    final target =
        '${host ?? _host ?? _environment['HTK_DAEMON_HOST'] ?? '127.0.0.1'}:'
        '${port ?? _port ?? int.tryParse(_environment['HTK_DAEMON_PORT'] ?? '') ?? 8090}';
    final ownership = this.ownership;
    if (ownership == DaemonOwnership.external) {
      return DaemonRestartResult(
        restarted: false,
        external: true,
        message:
            'The daemon at $target was started outside HTK. HTK does not '
            'stop external daemons; quit it from its own terminal or app, then '
            'use Retry.',
      );
    }

    // A crash restart may be queued with no live process; a manual restart
    // takes over that responsibility instead of racing a second timer.
    _restartTimer?.cancel();
    _restartTimer = null;

    if (ownership == DaemonOwnership.owned) {
      final pid = _pid;
      final stopped = await stopOwned();
      if (!stopped) {
        return DaemonRestartResult(
          restarted: false,
          message:
              'The managed daemon${pid == null ? '' : ' (pid $pid)'} did not '
              'exit after SIGTERM/SIGKILL. Check $target and $_logPath, then '
              'try again.',
        );
      }
      // A deliberate restart starts with a fresh crash budget.
      _restartCount = 0;
    }

    final result = await ensureRunning(host: host, port: port);
    return DaemonRestartResult(
      restarted: result.started,
      owned: result.owned,
      message: result.message,
    );
  }

  /// SIGTERM, then SIGKILL after [stopTimeout]. Best effort; true when the
  /// process reported an exit code.
  Future<bool> _terminate(Process process) async {
    try {
      process.kill(ProcessSignal.sigterm);
    } catch (_) {
      // Already gone, or permission denied: the exit check below decides.
    }
    final code = await Future.any<int?>([
      process.exitCode.then<int?>((code) => code),
      Future<int?>.delayed(stopTimeout, () => null),
    ]);
    if (code != null) return true;
    try {
      process.kill(ProcessSignal.sigkill);
    } catch (_) {}
    final forced = await Future.any<int?>([
      process.exitCode.then<int?>((code) => code),
      Future<int?>.delayed(const Duration(seconds: 1), () => null),
    ]);
    return forced != null;
  }

  /// The binary's `--version` (e.g. `0.1.0`), or null when unavailable.
  Future<String?> daemonVersion() async {
    final cached = _daemonVersion;
    if (cached != null) return cached;
    final binary =
        _binaryPath ??
        resolveDaemonBinary(
          resolvedExecutable: _resolvedExecutable,
          environment: _environment,
          home: _home,
        );
    if (binary == null) return null;
    try {
      final result = await _runProcess(binary, const ['--version']);
      if (result.exitCode != 0) return null;
      final output = '${result.stdout}'.trim();
      if (output.isEmpty) return null;
      final match = RegExp(r'\d+\.\d+\.\d+\S*').firstMatch(output);
      return _daemonVersion = match?.group(0) ?? output;
    } catch (_) {
      return null;
    }
  }

  Future<void> _attachLog(Process process) async {
    await _closeLog();
    try {
      final file = File(_logPath);
      file.parent.createSync(recursive: true);
      final sink = file.openWrite(mode: FileMode.append);
      sink.writeln(
        '[${DateTime.now().toIso8601String()}] supervisor: started pid '
        '${process.pid} ($_binaryPath)',
      );
      _logSink = sink;
      void copy(List<int> bytes) {
        try {
          sink.add(bytes);
        } catch (_) {
          // Logging must never take down the app.
        }
      }

      process.stdout.listen(copy, onError: (Object _) {});
      process.stderr.listen(copy, onError: (Object _) {});
    } catch (_) {
      _logSink = null;
    }
  }

  Future<void> _closeLog() {
    final sink = _logSink;
    _logSink = null;
    if (sink == null) return _logClosing ?? Future<void>.value();
    final closing = sink.close().catchError((Object _) {});
    _logClosing = closing;
    return closing;
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _restartTimer?.cancel();
    _restartTimer = null;
    unawaited(_closeLog());
    super.dispose();
  }
}
