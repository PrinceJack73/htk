import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/platform/app_shell.dart';

class _FakeTransport implements AppShellTransport {
  final List<String> calls = [];
  final List<Object?> arguments = [];
  Object? initReply = const {
    'available': true,
    'launchAtLogin': true,
    'launchAtLoginSupported': true,
    'menuBarMode': false,
    'closeToTray': true,
    'recording': true,
    'paused': 0,
    'systemProxy': false,
  };
  Future<Object?> Function(MethodCall call)? handler;

  @override
  Future<Object?> invokeMethod(String method, [Object? arguments]) async {
    calls.add(method);
    this.arguments.add(arguments);
    if (method == 'init') return initReply;
    if (method.startsWith('set')) {
      return {
        ...(initReply! as Map),
        'menuBarMode': method == 'setMenuBarMode'
            ? (arguments as Map)['enabled']
            : false,
        'closeToTray': method == 'setCloseToTray'
            ? (arguments as Map)['enabled']
            : true,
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

  Future<void> emit(String method, [Object? arguments]) async {
    await handler?.call(MethodCall(method, arguments));
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('AppShell state', () {
    test('init adopts the native state', () async {
      final transport = _FakeTransport();
      final shell = AppShell(transport: transport, isMacOS: true);
      addTearDown(shell.dispose);

      await shell.init();

      expect(transport.calls, ['init']);
      expect(shell.available, isTrue);
      expect(shell.state.launchAtLogin, isTrue);
      expect(shell.state.launchAtLoginSupported, isTrue);
      expect(shell.state.closeToTray, isTrue);
      expect(shell.state.menuBarMode, isFalse);
    });

    test('setters send enabled and apply the native reply', () async {
      final transport = _FakeTransport();
      final shell = AppShell(transport: transport, isMacOS: true);
      addTearDown(shell.dispose);
      await shell.init();

      await shell.setMenuBarMode(true);
      expect(transport.calls.last, 'setMenuBarMode');
      expect(transport.arguments.last, {'enabled': true});
      expect(shell.state.menuBarMode, isTrue);

      await shell.setCloseToTray(false);
      expect(transport.calls.last, 'setCloseToTray');
      expect(transport.arguments.last, {'enabled': false});
      expect(shell.state.closeToTray, isFalse);

      await shell.setLaunchAtLogin(false);
      expect(transport.calls.last, 'setLaunchAtLogin');
      expect(transport.arguments.last, {'enabled': false});
    });

    test('launch-at-login is a local no-op when unsupported', () async {
      final transport = _FakeTransport()
        ..initReply = const {
          'available': true,
          'launchAtLogin': false,
          'launchAtLoginSupported': false,
          'menuBarMode': false,
          'closeToTray': false,
          'recording': false,
          'paused': 0,
          'systemProxy': false,
        };
      final shell = AppShell(transport: transport, isMacOS: true);
      addTearDown(shell.dispose);
      await shell.init();

      await shell.setLaunchAtLogin(true);
      expect(transport.calls, ['init']);
      expect(shell.state.launchAtLogin, isTrue);
    });

    test('updateCapture mirrors recording, pause count and proxy', () async {
      final transport = _FakeTransport();
      final shell = AppShell(transport: transport, isMacOS: true);
      addTearDown(shell.dispose);
      await shell.init();

      await shell.updateCapture(
        recording: false,
        pausedCount: 3,
        systemProxy: true,
      );

      expect(transport.calls.last, 'updateStatus');
      expect(transport.arguments.last, {
        'recording': false,
        'paused': 3,
        'systemProxy': true,
      });
      expect(shell.state.recording, isFalse);
      expect(shell.state.pausedCount, 3);

      // Unchanged state is not pushed again.
      final calls = transport.calls.length;
      await shell.updateCapture(
        recording: false,
        pausedCount: 3,
        systemProxy: true,
      );
      expect(transport.calls.length, calls);
    });

    test(
      'native actions reach onAction, including native state pushes',
      () async {
        final transport = _FakeTransport();
        final shell = AppShell(transport: transport, isMacOS: true);
        addTearDown(shell.dispose);
        await shell.init();
        final actions = <AppShellAction>[];
        shell.onAction = actions.add;

        for (final name in [
          'pause',
          'resume',
          'toggleProxy',
          'openWindow',
          'quit',
        ]) {
          await transport.emit('action', name);
        }
        expect(actions, [
          AppShellAction.pause,
          AppShellAction.resume,
          AppShellAction.toggleProxy,
          AppShellAction.openWindow,
          AppShellAction.quit,
        ]);

        await transport.emit('state', {
          'available': true,
          'menuBarMode': true,
          'closeToTray': false,
          'launchAtLogin': true,
          'launchAtLoginSupported': true,
        });
        expect(shell.state.menuBarMode, isTrue);
        expect(shell.state.closeToTray, isFalse);
      },
    );

    test('unavailable wrapper is inert', () async {
      final transport = _FakeTransport();
      final shell = AppShell.unavailable();
      addTearDown(shell.dispose);
      final actions = <AppShellAction>[];
      shell.onAction = actions.add;

      await shell.init();
      await shell.setMenuBarMode(true);
      await shell.setCloseToTray(true);
      await shell.setLaunchAtLogin(true);
      await shell.updateCapture(recording: true, pausedCount: 2);
      await shell.openWindow();
      await shell.terminateApp();

      expect(shell.available, isFalse);
      expect(transport.calls, isEmpty);
    });
  });

  group('Keychain secrets', () {
    test('set, get and delete round-trip through the shell channel', () async {
      final transport = _FakeTransport();
      final shell = AppShell(transport: transport, isMacOS: true);
      addTearDown(shell.dispose);
      await shell.init();

      expect(
        await shell.secretSet('api.environment.env_1.token', 's3cret'),
        isTrue,
      );
      expect(transport.calls.last, 'secretSet');
      expect(transport.arguments.last, {
        'account': 'api.environment.env_1.token',
        'value': 's3cret',
      });
      expect(await shell.secretDelete('api.environment.env_1.token'), isTrue);
      expect(transport.calls.last, 'secretDelete');
      expect(await shell.secretGet('api.environment.env_1.token'), isNull);
      expect(shell.canStoreSecrets, isTrue);
    });

    test('non-macOS is an inert fallback', () async {
      final transport = _FakeTransport();
      final shell = AppShell(transport: transport, isMacOS: false);
      addTearDown(shell.dispose);
      expect(await shell.secretGet('a'), isNull);
      expect(await shell.secretSet('a', 'b'), isFalse);
      expect(await shell.secretDelete('a'), isFalse);
      expect(shell.canStoreSecrets, isFalse);
    });
  });

  group('MethodChannel transport', () {
    const channel = MethodChannel('htk/shell');
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

    tearDown(() => messenger.setMockMethodCallHandler(channel, null));

    test('drives the real channel and receives native actions', () async {
      final calls = <MethodCall>[];
      messenger.setMockMethodCallHandler(channel, (call) async {
        calls.add(call);
        return {
          'available': true,
          'launchAtLogin': false,
          'launchAtLoginSupported': true,
          'menuBarMode': true,
          'closeToTray': true,
          'recording': true,
          'paused': 4,
          'systemProxy': false,
        };
      });

      final shell = AppShell(isMacOS: true);
      addTearDown(shell.dispose);
      final actions = <AppShellAction>[];
      shell.onAction = actions.add;

      await shell.init();
      expect(calls.single.method, 'init');
      expect(shell.state.menuBarMode, isTrue);
      expect(shell.state.pausedCount, 4);

      final codec = const StandardMethodCodec();
      await messenger.handlePlatformMessage(
        'htk/shell',
        codec.encodeMethodCall(const MethodCall('action', 'toggleProxy')),
        (_) {},
      );
      expect(actions, [AppShellAction.toggleProxy]);
    });
  });
}
