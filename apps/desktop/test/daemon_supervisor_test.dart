import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/daemon_supervisor.dart';

class _FakeSink implements IOSink {
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

/// Minimal [Process] stand-in: records signals and lets the test decide when
/// the process exits.
class _FakeProcess implements Process {
  _FakeProcess(this.pid, {this.exitOnSigterm = true});

  @override
  final int pid;
  final bool exitOnSigterm;
  final Completer<int> _exit = Completer<int>();
  final List<ProcessSignal> signals = [];

  bool get exited => _exit.isCompleted;

  @override
  Stream<List<int>> get stdout => const Stream<List<int>>.empty();

  @override
  Stream<List<int>> get stderr => const Stream<List<int>>.empty();

  @override
  IOSink get stdin => _FakeSink();

  @override
  Future<int> get exitCode => _exit.future;

  @override
  bool kill([ProcessSignal signal = ProcessSignal.sigterm]) {
    signals.add(signal);
    if (signal == ProcessSignal.sigkill || exitOnSigterm) {
      _exit.complete(0);
    }
    return true;
  }

  void exit(int code) {
    if (!_exit.isCompleted) _exit.complete(code);
  }
}

Future<void> _settle([int turns = 8]) async {
  for (var i = 0; i < turns; i++) {
    await Future<void>.delayed(Duration.zero);
  }
}

void main() {
  group('bundled binary resolution', () {
    test('maps Contents/MacOS/<exe> to Contents/Resources/bin/htk', () {
      expect(
        bundledDaemonBinary('/Applications/HTK.app/Contents/MacOS/htk_desktop'),
        '/Applications/HTK.app/Contents/Resources/bin/htk',
      );
      expect(
        bundledDaemonBinary(
          '/Users/tester/My Builds/HTK Debug.app/Contents/MacOS/htk_desktop',
        ),
        '/Users/tester/My Builds/HTK Debug.app/Contents/Resources/bin/htk',
      );
    });

    test('returns null outside an app bundle', () {
      expect(bundledDaemonBinary('/Users/tester/build/htk_desktop'), isNull);
      expect(
        bundledDaemonBinary('/Users/tester/htk_desktop.app/htk_desktop'),
        isNull,
      );
    });

    test('searches the bundle before HTK_BIN and dev installs', () {
      final path = daemonBinarySearchPath(
        resolvedExecutable: '/Applications/HTK.app/Contents/MacOS/htk_desktop',
        environment: {'HOME': '/Users/tester', 'HTK_BIN': '/custom/htk'},
        home: '/Users/tester',
      );
      expect(path.first, '/Applications/HTK.app/Contents/Resources/bin/htk');
      expect(path, contains('/custom/htk'));
      expect(path, contains('/Users/tester/.cargo/bin/htk'));
      expect(path, contains('/opt/homebrew/bin/htk'));
    });

    test('resolveDaemonBinary prefers an existing bundled binary', () {
      final root = Directory.systemTemp.createTempSync('htk-bundle');
      addTearDown(() => root.deleteSync(recursive: true));
      final bundle = Directory('${root.path}/HTK.app')..createSync();
      File('${bundle.path}/Contents/MacOS/htk_desktop')
        ..createSync(recursive: true)
        ..writeAsStringSync('');
      final bundled = File('${bundle.path}/Contents/Resources/bin/htk')
        ..createSync(recursive: true)
        ..writeAsStringSync('#!/bin/sh\n');

      expect(
        resolveDaemonBinary(
          resolvedExecutable: '${bundle.path}/Contents/MacOS/htk_desktop',
          environment: {'HOME': root.path, 'HTK_BIN': '/custom/htk'},
          home: root.path,
        ),
        bundled.path,
      );
    });
  });

  group('ensureRunning', () {
    test('reuses an already-listening daemon without owning it', () async {
      var starts = 0;
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '/Applications/HTK.app/Contents/MacOS/htk_desktop',
        environment: {'HOME': '/tmp/none'},
        home: '/tmp/none',
        probePort: (_, _) async => true,
        startProcess: (_, _) async {
          starts++;
          throw StateError('must not spawn');
        },
        logPath: '${Directory.systemTemp.path}/htk-test-unused.log',
      );
      addTearDown(supervisor.dispose);

      final result = await supervisor.ensureRunning(
        host: '127.0.0.1',
        port: 8090,
      );

      expect(result.started, isTrue);
      expect(result.owned, isFalse);
      expect(starts, 0);
      expect(supervisor.ownership, DaemonOwnership.external);
      expect(supervisor.phase, DaemonSupervisorPhase.runningExternal);
      expect(await supervisor.stopOwned(), isFalse);
    });

    test('spawns the bundled binary, tracks it and stops it', () async {
      final root = Directory.systemTemp.createTempSync('htk-supervisor');
      addTearDown(() => root.deleteSync(recursive: true));
      final bundle = Directory('${root.path}/HTK.app')..createSync();
      final binary = File('${bundle.path}/Contents/Resources/bin/htk')
        ..createSync(recursive: true)
        ..writeAsStringSync('#!/bin/sh\n');

      var listening = false;
      var starts = 0;
      final processes = <_FakeProcess>[];
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '${bundle.path}/Contents/MacOS/htk_desktop',
        environment: {'HOME': root.path},
        home: root.path,
        readinessPollInterval: const Duration(milliseconds: 1),
        probePort: (_, _) async => listening,
        startProcess: (executable, arguments) async {
          starts++;
          expect(executable, binary.path);
          expect(arguments, ['daemon', '--grpc', '127.0.0.1:8091']);
          final process = _FakeProcess(4242 + starts);
          processes.add(process);
          listening = true;
          return process;
        },
        logPath: '${root.path}/.htk/daemon.managed.log',
      );
      addTearDown(supervisor.dispose);

      final pending = supervisor.ensureRunning(port: 8091);
      expect(supervisor.starting, isTrue);
      final result = await pending;
      expect(supervisor.starting, isFalse);

      expect(result.started, isTrue);
      expect(result.owned, isTrue);
      expect(supervisor.owned, isTrue);
      expect(supervisor.ownership, DaemonOwnership.owned);
      expect(supervisor.phase, DaemonSupervisorPhase.runningOwned);
      expect(supervisor.pid, 4243);

      expect(await supervisor.stopOwned(), isTrue);
      expect(processes.single.signals, [ProcessSignal.sigterm]);
      expect(supervisor.owned, isFalse);
      expect(supervisor.phase, DaemonSupervisorPhase.stopped);

      final log = File(supervisor.logPath).readAsStringSync();
      expect(log, contains('supervisor: started pid 4243'));
      expect(log, contains(binary.path));
    });

    test('reports a daemon that never listens and stops the process', () async {
      final root = Directory.systemTemp.createTempSync('htk-timeout');
      addTearDown(() => root.deleteSync(recursive: true));
      final binary = File('${root.path}/htk')..writeAsStringSync('#!/bin/sh\n');
      final process = _FakeProcess(7);
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '${root.path}/htk_desktop',
        environment: {'HOME': root.path, 'HTK_BIN': binary.path},
        home: root.path,
        readinessTimeout: const Duration(milliseconds: 20),
        readinessPollInterval: const Duration(milliseconds: 1),
        stopTimeout: const Duration(milliseconds: 20),
        probePort: (_, _) async => false,
        startProcess: (_, _) async => process,
        logPath: '${root.path}/daemon.managed.log',
      );
      addTearDown(supervisor.dispose);

      final result = await supervisor.ensureRunning(
        host: '127.0.0.1',
        port: 8092,
      );

      expect(result.started, isFalse);
      expect(result.message, contains('nothing is listening'));
      expect(process.signals, contains(ProcessSignal.sigterm));
      expect(supervisor.owned, isFalse);
      expect(supervisor.phase, DaemonSupervisorPhase.failed);
    });

    test('restarts an owned daemon after a crash with backoff', () async {
      final root = Directory.systemTemp.createTempSync('htk-restart');
      addTearDown(() => root.deleteSync(recursive: true));
      final binary = File('${root.path}/htk')..writeAsStringSync('#!/bin/sh\n');

      var live = 0;
      final processes = <_FakeProcess>[];
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '${root.path}/htk_desktop',
        environment: {'HOME': root.path, 'HTK_BIN': binary.path},
        home: root.path,
        readinessPollInterval: const Duration(milliseconds: 1),
        retryBaseDelay: Duration.zero,
        maxRestarts: 3,
        probePort: (_, _) async => live > 0,
        startProcess: (_, _) async {
          final process = _FakeProcess(100 + processes.length);
          processes.add(process);
          live++;
          return process;
        },
        logPath: '${root.path}/daemon.managed.log',
      );
      addTearDown(supervisor.dispose);

      expect((await supervisor.ensureRunning(port: 8093)).owned, isTrue);
      expect(processes.length, 1);

      // Simulate the daemon dying while the app is running.
      live = 0;
      processes.first.exit(1);
      await _settle(30);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await _settle(30);

      expect(processes.length, 2);
      expect(supervisor.restartCount, 1);
      expect(supervisor.phase, DaemonSupervisorPhase.runningOwned);

      // The restarted process is the one now owned; stopping it must not
      // trigger another restart.
      expect(await supervisor.stopOwned(), isTrue);
      await _settle(30);
      expect(processes.length, 2);
    });

    test('stopOwned cancels a scheduled crash restart', () async {
      final root = Directory.systemTemp.createTempSync('htk-cancel');
      addTearDown(() => root.deleteSync(recursive: true));
      final binary = File('${root.path}/htk')..writeAsStringSync('#!/bin/sh\n');
      var live = 0;
      final processes = <_FakeProcess>[];
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '${root.path}/htk_desktop',
        environment: {'HOME': root.path, 'HTK_BIN': binary.path},
        home: root.path,
        readinessPollInterval: const Duration(milliseconds: 1),
        retryBaseDelay: const Duration(milliseconds: 80),
        probePort: (_, _) async => live > 0,
        startProcess: (_, _) async {
          final process = _FakeProcess(300 + processes.length);
          processes.add(process);
          live++;
          return process;
        },
        logPath: '${root.path}/daemon.managed.log',
      );
      addTearDown(supervisor.dispose);

      await supervisor.ensureRunning(port: 8096);
      live = 0;
      processes.single.exit(1);
      await _settle(20);

      // The restart is scheduled but has not fired; quitting must cancel it.
      await supervisor.stopOwned();
      await Future<void>.delayed(const Duration(milliseconds: 150));
      expect(processes.length, 1);
      expect(supervisor.phase, DaemonSupervisorPhase.stopped);
    });

    test('gives up after maxRestarts', () async {
      final root = Directory.systemTemp.createTempSync('htk-giveup');
      addTearDown(() => root.deleteSync(recursive: true));
      final binary = File('${root.path}/htk')..writeAsStringSync('#!/bin/sh\n');
      var live = 0;
      final processes = <_FakeProcess>[];
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '${root.path}/htk_desktop',
        environment: {'HOME': root.path, 'HTK_BIN': binary.path},
        home: root.path,
        readinessPollInterval: const Duration(milliseconds: 1),
        retryBaseDelay: Duration.zero,
        maxRestarts: 1,
        probePort: (_, _) async => live > 0,
        startProcess: (_, _) async {
          final process = _FakeProcess(200 + processes.length);
          processes.add(process);
          live++;
          return process;
        },
        logPath: '${root.path}/daemon.managed.log',
      );
      addTearDown(supervisor.dispose);

      await supervisor.ensureRunning(port: 8094);
      live = 0;
      processes.first.exit(1);
      await _settle(30);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await _settle(30);
      expect(processes.length, 2);

      live = 0;
      processes.last.exit(1);
      await _settle(30);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await _settle(30);

      expect(processes.length, 2);
      expect(supervisor.phase, DaemonSupervisorPhase.failed);
      expect(supervisor.lastError, contains('giving up'));
    });
  });

  group('restart', () {
    test('restarts an owned daemon and starts a fresh process', () async {
      final root = Directory.systemTemp.createTempSync('htk-restart-action');
      addTearDown(() => root.deleteSync(recursive: true));
      final binary = File('${root.path}/htk')..writeAsStringSync('#!/bin/sh\n');
      final processes = <_FakeProcess>[];
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '${root.path}/htk_desktop',
        environment: {'HOME': root.path, 'HTK_BIN': binary.path},
        home: root.path,
        readinessPollInterval: const Duration(milliseconds: 1),
        probePort: (_, _) async =>
            processes.isNotEmpty && !processes.last.exited,
        startProcess: (_, _) async {
          final process = _FakeProcess(500 + processes.length);
          processes.add(process);
          return process;
        },
        logPath: '${root.path}/daemon.managed.log',
      );
      // Stop the fake process before deleting the temp directory: Windows
      // keeps the open log file locked until the sink has finished closing.
      addTearDown(() async {
        await supervisor.stopOwned();
        supervisor.dispose();
        await Future<void>.delayed(const Duration(milliseconds: 20));
      });

      final first = await supervisor.ensureRunning(port: 8097);
      expect(first.owned, isTrue);
      final firstPid = supervisor.pid;
      expect(processes, hasLength(1));

      final result = await supervisor.restart(port: 8097);

      expect(result.restarted, isTrue);
      expect(result.owned, isTrue);
      expect(result.external, isFalse);
      expect(processes, hasLength(2));
      expect(processes.first.signals, contains(ProcessSignal.sigterm));
      expect(supervisor.pid, isNot(firstPid));
      expect(supervisor.ownership, DaemonOwnership.owned);
      expect(supervisor.phase, DaemonSupervisorPhase.runningOwned);
      expect(supervisor.restartCount, 0);
    });

    test('never kills an external daemon', () async {
      var starts = 0;
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '/Applications/HTK.app/Contents/MacOS/htk_desktop',
        environment: {'HOME': '/tmp/none'},
        home: '/tmp/none',
        probePort: (_, _) async => true,
        startProcess: (_, _) async {
          starts++;
          throw StateError('must not spawn');
        },
        logPath: '${Directory.systemTemp.path}/htk-test-restart-unused.log',
      );
      addTearDown(supervisor.dispose);

      await supervisor.ensureRunning(host: '127.0.0.1', port: 8098);
      expect(supervisor.ownership, DaemonOwnership.external);

      final result = await supervisor.restart(port: 8098);

      expect(result.restarted, isFalse);
      expect(result.external, isTrue);
      expect(result.message, contains('outside HTK'));
      expect(result.message, contains('does not stop external daemons'));
      expect(starts, 0);
      expect(supervisor.ownership, DaemonOwnership.external);
      expect(supervisor.phase, DaemonSupervisorPhase.runningExternal);
    });
  });

  group('versions and shutdown', () {
    test('parses the binary --version output', () async {
      final root = Directory.systemTemp.createTempSync('htk-version');
      addTearDown(() => root.deleteSync(recursive: true));
      final binary = File('${root.path}/htk')..writeAsStringSync('#!/bin/sh\n');
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '${root.path}/htk_desktop',
        environment: {'HOME': root.path, 'HTK_BIN': binary.path},
        home: root.path,
        runProcess: (executable, arguments) async {
          expect(executable, binary.path);
          expect(arguments, ['--version']);
          return ProcessResult(1, 0, 'htk 0.1.0\n', '');
        },
      );
      addTearDown(supervisor.dispose);

      expect(await supervisor.daemonVersion(), '0.1.0');
    });

    test('reports no version when no binary exists', () async {
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '/tmp/htk_desktop',
        environment: {'HOME': '/tmp/htk-no-such-home'},
        home: '/tmp/htk-no-such-home',
      );
      addTearDown(supervisor.dispose);

      expect(await supervisor.daemonVersion(), isNull);
    });

    test('stopOwned with a stubborn process escalates to SIGKILL', () async {
      final root = Directory.systemTemp.createTempSync('htk-kill');
      addTearDown(() => root.deleteSync(recursive: true));
      final binary = File('${root.path}/htk')..writeAsStringSync('#!/bin/sh\n');
      final process = _FakeProcess(9, exitOnSigterm: false);
      var probes = 0;
      final supervisor = DaemonSupervisor(
        resolvedExecutable: '${root.path}/htk_desktop',
        environment: {'HOME': root.path, 'HTK_BIN': binary.path},
        home: root.path,
        readinessPollInterval: const Duration(milliseconds: 1),
        stopTimeout: const Duration(milliseconds: 10),
        probePort: (_, _) async => ++probes > 1,
        startProcess: (_, _) async => process,
        logPath: '${root.path}/daemon.managed.log',
      );
      addTearDown(supervisor.dispose);

      await supervisor.ensureRunning(port: 8095);
      expect(await supervisor.stopOwned(), isTrue);
      expect(process.signals, [ProcessSignal.sigterm, ProcessSignal.sigkill]);
    });
  });
}
