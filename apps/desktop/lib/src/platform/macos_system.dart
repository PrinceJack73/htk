/// macOS system integration: system proxy and CA trust.
///
/// Reads are unprivileged (`networksetup -get…`, `security verify-cert`).
/// Writes go through `osascript … with administrator privileges`, which shows
/// the normal macOS authorization prompt.
library;

import 'dart:convert';
import 'dart:io';

typedef ProcessRunner = Future<ProcessResult> Function(
  String executable,
  List<String> arguments,
);

Future<ProcessResult> _runProcess(String executable, List<String> arguments) =>
    Process.run(executable, arguments);

class SystemIntegrationException implements Exception {
  SystemIntegrationException(this.message);

  final String message;

  @override
  String toString() => message;
}

class ProxyStatus {
  const ProxyStatus({
    required this.enabled,
    required this.host,
    required this.port,
  });

  final bool enabled;
  final String host;
  final int port;

  bool matches(String expectedHost, int expectedPort) =>
      enabled && host == expectedHost && port == expectedPort;

  static const disabled = ProxyStatus(enabled: false, host: '', port: 0);
}

/// `networksetup -listnetworkserviceorder` → service name for a device.
String? serviceForInterface(String orderOutput, String device) {
  final lines = const LineSplitter().convert(orderOutput);
  String? candidate;
  for (final line in lines) {
    final service = RegExp(r'^\(\d+\)\s+(.+)$').firstMatch(line.trim());
    if (service != null) {
      candidate = service.group(1)!.trim();
      continue;
    }
    final hardware = RegExp(r'Device:\s*(\S+?)\)').firstMatch(line);
    if (hardware != null && hardware.group(1) == device) {
      return candidate;
    }
  }
  return null;
}

ProxyStatus parseProxyOutput(String output) {
  bool enabled = false;
  String host = '';
  int port = 0;
  for (final line in const LineSplitter().convert(output)) {
    final parts = line.split(':');
    if (parts.length < 2) continue;
    final key = parts.first.trim().toLowerCase();
    final value = parts.sublist(1).join(':').trim();
    switch (key) {
      case 'enabled':
        enabled = value.toLowerCase() == 'yes';
      case 'server':
        host = value;
      case 'port':
        port = int.tryParse(value) ?? 0;
    }
  }
  return ProxyStatus(enabled: enabled, host: host, port: port);
}

/// Web and secure proxies are configured together; either being enabled means
/// traffic is being redirected.
ProxyStatus combineProxyOutputs(String web, String secure) {
  final webStatus = parseProxyOutput(web);
  final secureStatus = parseProxyOutput(secure);
  if (webStatus.enabled) return webStatus;
  if (secureStatus.enabled) return secureStatus;
  return ProxyStatus.disabled;
}

/// Injectable for tests; the macOS implementation is the default.
abstract class SystemIntegration {
  Future<String?> primaryService();
  Future<ProxyStatus> proxyStatus(String service);
  Future<bool> isCaTrusted(String caPath);
  Future<void> setProxy({
    required String service,
    required String host,
    required int port,
    required bool enabled,
  });
  Future<void> setCaTrust({required String caPath, required bool trusted});
}

/// The user's login keychain, which is where user-domain trust lives.
String loginKeychainPath() {
  final home = Platform.environment['HOME'] ?? '';
  final modern = '$home/Library/Keychains/login.keychain-db';
  if (File(modern).existsSync()) return modern;
  return '$home/Library/Keychains/login.keychain';
}

class MacosSystem implements SystemIntegration {
  MacosSystem({ProcessRunner? runner}) : _run = runner ?? _runProcess;

  final ProcessRunner _run;

  @override
  Future<String?> primaryService() async {
    final route = await _run('route', ['-n', 'get', 'default']);
    if (route.exitCode != 0) return null;
    final device = RegExp(r'interface:\s*(\S+)')
        .firstMatch(route.stdout as String)
        ?.group(1);
    if (device == null) return null;
    final order = await _run('networksetup', ['-listnetworkserviceorder']);
    return serviceForInterface(order.stdout as String, device);
  }

  @override
  Future<ProxyStatus> proxyStatus(String service) async {
    final web = await _run('networksetup', ['-getwebproxy', service]);
    final secure = await _run('networksetup', ['-getsecurewebproxy', service]);
    return combineProxyOutputs(web.stdout as String, secure.stdout as String);
  }

  /// A CA is trusted when `security verify-cert` accepts it as a root.
  @override
  Future<bool> isCaTrusted(String caPath) async {
    if (!File(caPath).existsSync()) return false;
    final result = await _run('security', ['verify-cert', '-c', caPath, '-p', 'basic']);
    return result.exitCode == 0;
  }

  @override
  Future<void> setProxy({
    required String service,
    required String host,
    required int port,
    required bool enabled,
  }) async {
    final quoted = _quote(service);
    final commands = enabled
        ? [
            'networksetup -setwebproxy $quoted $host $port',
            'networksetup -setsecurewebproxy $quoted $host $port',
          ]
        : [
            'networksetup -setwebproxystate $quoted off',
            'networksetup -setsecurewebproxystate $quoted off',
          ];
    await _runAdmin(commands.join(' && '));
  }

  /// Trusts the CA for the current user.
  ///
  /// The admin domain (`-d`) cannot ask for interaction when `security` is
  /// launched as root by `do shell script`, which fails with
  /// "authorization was denied since no user interaction was possible".
  /// User-domain trust needs no admin prompt and is what the Security
  /// framework honours for Safari/Chrome and most apps.
  @override
  Future<void> setCaTrust({required String caPath, required bool trusted}) async {
    if (!File(caPath).existsSync()) {
      throw SystemIntegrationException('CA certificate not found at $caPath');
    }

    final result = trusted
        ? await _run('security', [
            'add-trusted-cert',
            '-r',
            'trustRoot',
            '-k',
            loginKeychainPath(),
            caPath,
          ])
        : await _run('security', ['remove-trusted-cert', caPath]);

    if (result.exitCode != 0) {
      final detail = (result.stderr as String).trim();
      throw SystemIntegrationException(
        detail.isNotEmpty
            ? detail
            : 'security exited ${result.exitCode} while updating trust',
      );
    }
  }

  Future<void> _runAdmin(String command) async {
    final script =
        'do shell script "${_escapeForAppleScript(command)}" with administrator privileges';
    final result = await _run('osascript', ['-e', script]);
    if (result.exitCode != 0) {
      final detail = (result.stderr as String).trim();
      final fallback = (result.stdout as String).trim();
      throw SystemIntegrationException(
        detail.isNotEmpty ? detail : (fallback.isNotEmpty ? fallback : 'Command failed'),
      );
    }
  }

  static String _quote(String value) => "'${value.replaceAll("'", "'\\''")}'";

  static String _escapeForAppleScript(String value) =>
      value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}
