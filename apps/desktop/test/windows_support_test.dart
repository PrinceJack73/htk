import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/daemon/daemon_launcher.dart';
import 'package:htk_desktop/src/daemon/daemon_supervisor.dart';
import 'package:htk_desktop/src/platform/app_shell.dart';

class _WindowsShellTransport implements AppShellTransport {
  final List<String> calls = [];
  final List<Object?> arguments = [];
  Future<Object?> Function(MethodCall call)? handler;

  @override
  Future<Object?> invokeMethod(String method, [Object? arguments]) async {
    calls.add(method);
    this.arguments.add(arguments);
    if (method == 'init' || method.startsWith('set')) {
      return {
        'available': true,
        'launchAtLogin': true,
        'launchAtLoginSupported': true,
        'menuBarMode': false,
        'closeToTray': true,
        'recording': true,
        'paused': 2,
        'systemProxy': false,
      };
    }
    return null;
  }

  @override
  void setMethodCallHandler(
    Future<Object?> Function(MethodCall call)? handler,
  ) {
    this.handler = handler;
  }
}

void main() {
  final sep = Platform.pathSeparator;

  group('Windows daemon lookup', () {
    test('finds the bundled htk.exe beside htk_desktop.exe', () {
      const executable = r'C:\Apps\HTK\htk_desktop.exe';
      expect(
        bundledDaemonBinary(executable),
        'C:${sep}Apps${sep}HTK${sep}htk.exe',
      );
    });

    test('non-executable paths are not a Windows bundle', () {
      expect(bundledDaemonBinary('/usr/local/bin/htk_desktop'), isNull);
    });

    test(
      'resolveDaemonBinary prefers the sibling htk.exe',
      skip: !Platform.isWindows,
      () {
        final dir = Directory.systemTemp.createTempSync('htk-win-bundle');
        addTearDown(() => dir.deleteSync(recursive: true));
        final desktop = File('${dir.path}${sep}htk_desktop.exe')
          ..writeAsStringSync('');
        final daemon = File('${dir.path}${sep}htk.exe')..writeAsStringSync('');
        expect(
          resolveDaemonBinary(
            resolvedExecutable: desktop.path,
            environment: {'USERPROFILE': dir.path},
            home: dir.path,
          ),
          daemon.path,
        );
      },
    );

    test('developer candidates probe cargo bin htk.exe on Windows paths', () {
      final candidates = daemonBinaryCandidates(
        environment: {
          'USERPROFILE': r'C:\Users\tester',
          'LOCALAPPDATA': r'C:\Users\tester\AppData\Local',
          'HTK_BIN': r'D:\tools\htk.exe',
        },
        home: r'C:\Users\tester',
      );
      expect(candidates.first, r'D:\tools\htk.exe');
      expect(candidates, contains(r'C:\Users\tester\.cargo\bin\htk.exe'));
      expect(
        candidates,
        contains(r'C:\Users\tester\AppData\Local\Programs\HTK\htk.exe'),
      );
      expect(candidates.any((path) => path.startsWith('/')), isFalse);
    });
  });

  group('Windows native shell', () {
    test(
      'init adopts tray/login state and exposes Credential Manager',
      () async {
        final transport = _WindowsShellTransport();
        final shell = AppShell(
          transport: transport,
          isMacOS: false,
          isWindows: true,
        );
        addTearDown(shell.dispose);

        await shell.init();

        expect(transport.calls, ['init']);
        expect(shell.available, isTrue);
        expect(shell.canStoreSecrets, isTrue);
        expect(shell.supportsMenuBarMode, isFalse);
        expect(shell.state.launchAtLogin, isTrue);
        expect(shell.state.closeToTray, isTrue);
        expect(shell.state.pausedCount, 2);

        await shell.setAppearance('dark');
        expect(transport.calls.last, 'setAppearance');
        await shell.setCloseToTray(false);
        expect(transport.calls.last, 'setCloseToTray');
        expect(transport.arguments.last, {'enabled': false});

        expect(await shell.secretSet('api.token', 'value'), isTrue);
        expect(transport.calls.last, 'secretSet');
        expect(await shell.secretGet('api.token'), isNull);
        expect(await shell.secretDelete('api.token'), isTrue);
      },
    );
  });
}
