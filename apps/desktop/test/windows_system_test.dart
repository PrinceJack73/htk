import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/platform/windows_system.dart';

class _Recorder {
  final List<List<String>> calls = [];
  final Map<String, ProcessResult> replies = {};
  ProcessResult Function(String executable, List<String> arguments)? handler;

  Future<ProcessResult> call(String executable, List<String> arguments) async {
    calls.add([executable, ...arguments]);
    if (handler != null) return handler!(executable, arguments);
    for (final entry in replies.entries) {
      if (executable == entry.key || arguments.contains(entry.key)) {
        return entry.value;
      }
    }
    if (executable == 'powershell.exe') {
      return ProcessResult(0, 0, '', '');
    }
    return ProcessResult(0, 0, '', '');
  }
}

void main() {
  group('Windows registry proxy parsing', () {
    test('parses enabled per-protocol ProxyServer output', () {
      final status = parseWindowsProxyRegistry(
        enableOutput: '''
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1

''',
        serverOutput: '''
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyServer    REG_SZ    http=127.0.0.1:8081;https=127.0.0.1:8081

''',
      );
      expect(status.enabled, isTrue);
      expect(status.host, '127.0.0.1');
      expect(status.port, 8081);
      expect(status.matches('127.0.0.1', 8081), isTrue);
    });

    test('treats missing or zero ProxyEnable as disabled', () {
      expect(
        parseWindowsProxyRegistry(
          enableOutput: '    ProxyEnable    REG_DWORD    0x0\n',
          serverOutput: '    ProxyServer    REG_SZ    http=127.0.0.1:8081\n',
        ).enabled,
        isFalse,
      );
      expect(
        parseWindowsProxyRegistry(
          enableOutput: 'ERROR: The system was unable to find the specified registry key or value.\n',
          serverOutput: '',
        ).enabled,
        isFalse,
      );
    });

    test('parses bare, IPv6 and HTTPS-only server values', () {
      final bare = parseWindowsProxyRegistry(
        enableOutput: '    ProxyEnable    REG_DWORD    1\n',
        serverOutput: '    ProxyServer    REG_SZ    10.0.0.5:3128\n',
      );
      expect((bare.enabled, bare.host, bare.port), (true, '10.0.0.5', 3128));

      final httpsOnly = parseWindowsProxyRegistry(
        enableOutput: '    ProxyEnable    REG_DWORD    0x1\n',
        serverOutput: '    ProxyServer    REG_SZ    https=proxy.local:8443;socks=127.0.0.1:1080\n',
      );
      expect(
        (httpsOnly.enabled, httpsOnly.host, httpsOnly.port),
        (true, 'proxy.local', 8443),
      );

      final ipv6 = parseWindowsProxyRegistry(
        enableOutput: '    ProxyEnable    REG_DWORD    0x1\n',
        serverOutput: '    ProxyServer    REG_SZ    http=[::1]:8081\n',
      );
      expect((ipv6.enabled, ipv6.host, ipv6.port), (true, '::1', 8081));
    });

    test('enabled without a server is not considered active', () {
      final status = parseWindowsProxyRegistry(
        enableOutput: '    ProxyEnable    REG_DWORD    0x1\n',
        serverOutput: '',
      );
      expect(status.enabled, isFalse);
    });

    test('builds a server value covering HTTP and HTTPS', () {
      expect(
        windowsProxyServerValue('127.0.0.1', 8081),
        'http=127.0.0.1:8081;https=127.0.0.1:8081',
      );
      expect(
        windowsProxyServerValue('::1', 8090),
        'http=[::1]:8090;https=[::1]:8090',
      );
    });
  });

  group('WindowsSystem', () {
    test('reports the current-user WinINet service', () async {
      final recorder = _Recorder();
      final system = WindowsSystem(runner: recorder.call);
      expect(await system.primaryService(), windowsProxyServiceLabel);
    });

    test('reads ProxyEnable and ProxyServer via reg query', () async {
      final recorder = _Recorder()
        ..handler = (executable, arguments) {
          if (executable == 'reg' && arguments.contains('ProxyEnable')) {
            return ProcessResult(
              0,
              0,
              '    ProxyEnable    REG_DWORD    0x1\n',
              '',
            );
          }
          return ProcessResult(
            0,
            0,
            '    ProxyServer    REG_SZ    http=127.0.0.1:8081;https=127.0.0.1:8081\n',
            '',
          );
        };
      final status = await WindowsSystem(runner: recorder.call)
          .proxyStatus(windowsProxyServiceLabel);
      expect(status.matches('127.0.0.1', 8081), isTrue);
      expect(recorder.calls[0], [
        'reg',
        'query',
        windowsInternetSettingsKey,
        '/v',
        'ProxyEnable',
      ]);
      expect(recorder.calls[1], [
        'reg',
        'query',
        windowsInternetSettingsKey,
        '/v',
        'ProxyServer',
      ]);
    });

    test('enable writes both registry values and refreshes WinINet', () async {
      final recorder = _Recorder();
      final system = WindowsSystem(runner: recorder.call);
      await system.setProxy(
        service: windowsProxyServiceLabel,
        host: '127.0.0.1',
        port: 8081,
        enabled: true,
      );
      expect(recorder.calls[0], [
        'reg',
        'add',
        windowsInternetSettingsKey,
        '/v',
        'ProxyEnable',
        '/t',
        'REG_DWORD',
        '/d',
        '1',
        '/f',
      ]);
      expect(recorder.calls[1], [
        'reg',
        'add',
        windowsInternetSettingsKey,
        '/v',
        'ProxyServer',
        '/t',
        'REG_SZ',
        '/d',
        'http=127.0.0.1:8081;https=127.0.0.1:8081',
        '/f',
      ]);
      expect(recorder.calls[2][0], 'powershell.exe');
      expect(recorder.calls[2], contains('-EncodedCommand'));
    });

    test(
      'disable only flips ProxyEnable and keeps working if refresh fails',
      () async {
        final recorder = _Recorder()
          ..handler = (executable, arguments) {
            if (executable == 'powershell.exe') {
              return ProcessResult(1, 1, '', 'restricted');
            }
            return ProcessResult(0, 0, '', '');
          };
        final system = WindowsSystem(runner: recorder.call);
        await system.setProxy(
          service: windowsProxyServiceLabel,
          host: '127.0.0.1',
          port: 8081,
          enabled: false,
        );
        expect(
          recorder.calls[0],
          containsAllInOrder(['ProxyEnable', '/d', '0']),
        );
        expect(
          recorder.calls.where((call) => call.contains('ProxyServer')),
          isEmpty,
        );
        expect(recorder.calls.last[0], 'powershell.exe');
      },
    );

    test('failing reg add surfaces stderr', () async {
      final recorder = _Recorder()
        ..handler = (executable, arguments) =>
            ProcessResult(1, 1, '', 'Access is denied.');
      expect(
        () => WindowsSystem(runner: recorder.call).setProxy(
          service: windowsProxyServiceLabel,
          host: '127.0.0.1',
          port: 8081,
          enabled: true,
        ),
        throwsA(
          predicate((error) => error.toString().contains('Access is denied.')),
        ),
      );
    });

    test('isCaTrusted returns false when the CA file is absent', () async {
      final recorder = _Recorder();
      final trusted = await WindowsSystem(runner: recorder.call).isCaTrusted(
        '${Directory.systemTemp.path}${Platform.pathSeparator}missing-ca.pem',
      );
      expect(trusted, isFalse);
      expect(recorder.calls, isEmpty);
    });

    test(
      'isCaTrusted checks the CurrentUser Root store via PowerShell',
      () async {
        final dir = Directory.systemTemp.createTempSync('htk-ca-check');
        addTearDown(() => dir.deleteSync(recursive: true));
        final ca = File('${dir.path}${Platform.pathSeparator}ca.pem')
          ..writeAsStringSync('-----BEGIN CERTIFICATE-----\n');
        final recorder = _Recorder()
          ..handler = (executable, arguments) => ProcessResult(0, 0, '', '');
        final system = WindowsSystem(runner: recorder.call);
        expect(await system.isCaTrusted(ca.path), isTrue);
        expect(recorder.calls.single[0], 'powershell.exe');
        expect(recorder.calls.single, contains('-EncodedCommand'));
      },
    );

    test(
      'trust and untrust call certutil for the CurrentUser Root store',
      () async {
        final dir = Directory.systemTemp.createTempSync('htk-ca-trust');
        addTearDown(() => dir.deleteSync(recursive: true));
        final ca = File('${dir.path}${Platform.pathSeparator}ca.pem')
          ..writeAsStringSync('-----BEGIN CERTIFICATE-----\n');
        final recorder = _Recorder()
          ..handler = (executable, arguments) {
            if (executable == 'powershell.exe') {
              return ProcessResult(
                0,
                0,
                '8B74573CE88016BC180429E24E93C1F45D3708A8\r\n',
                '',
              );
            }
            return ProcessResult(0, 0, '', '');
          };
        final system = WindowsSystem(runner: recorder.call);

        await system.setCaTrust(caPath: ca.path, trusted: true);
        expect(recorder.calls[0], [
          'certutil.exe',
          '-user',
          '-addstore',
          'Root',
          ca.path,
        ]);

        recorder.calls.clear();
        await system.setCaTrust(caPath: ca.path, trusted: false);
        expect(recorder.calls[0][0], 'powershell.exe');
        expect(recorder.calls[1], [
          'certutil.exe',
          '-user',
          '-delstore',
          'Root',
          '8B74573CE88016BC180429E24E93C1F45D3708A8',
        ]);
      },
    );
  });
}
