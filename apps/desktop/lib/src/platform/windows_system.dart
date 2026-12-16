/// Windows system integration: per-user WinINet proxy and CurrentUser CA trust.
///
/// Proxy settings live in `HKCU\...\Internet Settings` (`ProxyEnable`,
/// `ProxyServer`) and are broadcast to WinINet after each change. Certificate
/// trust uses the Windows CurrentUser Root store; adding a root CA shows the
/// normal Windows Security Warning so the user explicitly confirms it.
library;

import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'macos_system.dart';

Future<ProcessResult> _runProcess(String executable, List<String> arguments) =>
    Process.run(executable, arguments);

const String windowsInternetSettingsKey =
    r'HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings';

/// Label shown on the System page; Windows proxy settings are per user, not
/// per network service.
const String windowsProxyServiceLabel = 'Windows (current user)';

final RegExp _proxyEnablePattern = RegExp(
  r'^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)\s*$',
  multiLine: true,
);
final RegExp _proxyServerPattern = RegExp(
  r'^\s*ProxyServer\s+REG_SZ(?:[ \t]+(.*))?$',
  multiLine: true,
);

/// Build the `ProxyServer` value used for both HTTP and HTTPS.
String windowsProxyServerValue(String host, int port) {
  final formattedHost = host.contains(':') && !host.startsWith('[')
      ? '[$host]'
      : host;
  final endpoint = '$formattedHost:$port';
  return 'http=$endpoint;https=$endpoint';
}

/// Parse `reg query` output for `ProxyEnable` and `ProxyServer`.
ProxyStatus parseWindowsProxyRegistry({
  required String enableOutput,
  required String serverOutput,
}) {
  final enableMatch = _proxyEnablePattern.firstMatch(enableOutput);
  if (enableMatch == null) return ProxyStatus.disabled;
  final rawEnable = enableMatch.group(1)!;
  final enabled = rawEnable.toLowerCase().startsWith('0x')
      ? (int.tryParse(rawEnable.substring(2), radix: 16) ?? 0) != 0
      : (int.tryParse(rawEnable) ?? 0) != 0;
  if (!enabled) return ProxyStatus.disabled;

  final serverMatch = _proxyServerPattern.firstMatch(serverOutput);
  final rawServer = serverMatch?.group(1)?.trim() ?? '';
  if (rawServer.isEmpty) return ProxyStatus.disabled;

  // ProxyServer can be `host:port`, or a per-protocol list such as
  // `http=host:port;https=host:port`. Prefer the HTTP entry when present.
  String? chosen;
  for (final segment in rawServer.split(';')) {
    final trimmed = segment.trim();
    if (trimmed.isEmpty) continue;
    final equals = trimmed.indexOf('=');
    if (equals < 0) {
      chosen ??= trimmed;
      continue;
    }
    final protocol = trimmed.substring(0, equals).trim().toLowerCase();
    final endpoint = trimmed.substring(equals + 1).trim();
    if (protocol == 'http') {
      chosen = endpoint;
      break;
    }
    if (protocol == 'https') {
      chosen ??= endpoint;
    }
  }
  if (chosen == null || chosen.isEmpty) return ProxyStatus.disabled;

  var endpoint = chosen.replaceFirst(
    RegExp(r'^[a-zA-Z][a-zA-Z0-9+.-]*://'),
    '',
  );
  final slash = endpoint.indexOf('/');
  if (slash >= 0) endpoint = endpoint.substring(0, slash);

  String host;
  int port;
  final bracketed = RegExp(r'^\[([^\]]+)\]:(\d+)$').firstMatch(endpoint);
  if (bracketed != null) {
    host = bracketed.group(1)!;
    port = int.tryParse(bracketed.group(2)!) ?? 0;
  } else {
    final colon = endpoint.lastIndexOf(':');
    if (colon <= 0) return ProxyStatus.disabled;
    host = endpoint.substring(0, colon);
    port = int.tryParse(endpoint.substring(colon + 1)) ?? 0;
  }
  if (host.isEmpty || port <= 0) {
    return ProxyStatus(enabled: true, host: host, port: port);
  }
  return ProxyStatus(enabled: true, host: host, port: port);
}

class WindowsSystem implements SystemIntegration {
  WindowsSystem({ProcessRunner? runner}) : _run = runner ?? _runProcess;

  final ProcessRunner _run;

  @override
  Future<String?> primaryService() async => windowsProxyServiceLabel;

  @override
  Future<ProxyStatus> proxyStatus(String service) async {
    final enable = await _run('reg', [
      'query',
      windowsInternetSettingsKey,
      '/v',
      'ProxyEnable',
    ]);
    final server = await _run('reg', [
      'query',
      windowsInternetSettingsKey,
      '/v',
      'ProxyServer',
    ]);
    return parseWindowsProxyRegistry(
      enableOutput: enable.stdout.toString(),
      serverOutput: server.stdout.toString(),
    );
  }

  @override
  Future<void> setProxy({
    required String service,
    required String host,
    required int port,
    required bool enabled,
  }) async {
    await _regAdd('ProxyEnable', 'REG_DWORD', enabled ? '1' : '0');
    if (enabled) {
      await _regAdd(
        'ProxyServer',
        'REG_SZ',
        windowsProxyServerValue(host, port),
      );
    }
    await _refreshWinInet();
  }

  Future<void> _regAdd(String name, String type, String value) async {
    final result = await _run('reg', [
      'add',
      windowsInternetSettingsKey,
      '/v',
      name,
      '/t',
      type,
      '/d',
      value,
      '/f',
    ]);
    if (result.exitCode != 0) {
      throw SystemIntegrationException(
        _processDetail(
          result,
          'reg add $name failed (exit ${result.exitCode})',
        ),
      );
    }
  }

  /// Tell WinINet (and therefore most Windows apps) to reload the registry
  /// proxy values. Best effort: the registry write has already succeeded.
  Future<void> _refreshWinInet() async {
    const script = r'''
$ProgressPreference = 'SilentlyContinue'
$sig = '[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'
$t = Add-Type -MemberDefinition $sig -Name HtkWinInet -Namespace Htk -PassThru
[void]$t::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
[void]$t::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
''';
    try {
      await _runPowerShell(script);
    } catch (_) {
      // The proxy registry values are authoritative; a refresh failure only
      // delays pickup by apps that cache WinINet settings.
    }
  }

  @override
  Future<bool> isCaTrusted(String caPath) async {
    if (!File(caPath).existsSync()) return false;
    final script =
        '''
\$ProgressPreference = 'SilentlyContinue'
try {
  \$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('${_psQuote(caPath)}')
  if (Test-Path -LiteralPath ('Cert:\\CurrentUser\\Root\\' + \$cert.Thumbprint)) { exit 0 }
  exit 1
} catch { exit 2 }
''';
    final result = await _runPowerShell(script);
    return result.exitCode == 0;
  }

  @override
  Future<void> setCaTrust({
    required String caPath,
    required bool trusted,
  }) async {
    if (!File(caPath).existsSync()) {
      throw SystemIntegrationException('CA certificate not found at $caPath');
    }
    if (trusted) {
      // Windows shows its normal Security Warning dialog for a CurrentUser
      // Root store add; confirming it is the explicit trust decision.
      final result = await _run('certutil.exe', [
        '-user',
        '-addstore',
        'Root',
        caPath,
      ]);
      if (result.exitCode != 0) {
        throw SystemIntegrationException(
          _processDetail(
            result,
            'certutil exited ${result.exitCode} while trusting the CA',
          ),
        );
      }
      return;
    }

    final thumbprint = await _certificateThumbprint(caPath);
    if (thumbprint == null) {
      throw SystemIntegrationException(
        'Could not read the certificate thumbprint from $caPath',
      );
    }
    final result = await _run('certutil.exe', [
      '-user',
      '-delstore',
      'Root',
      thumbprint,
    ]);
    if (result.exitCode != 0) {
      throw SystemIntegrationException(
        _processDetail(
          result,
          'certutil exited ${result.exitCode} while removing CA trust',
        ),
      );
    }
  }

  Future<String?> _certificateThumbprint(String caPath) async {
    final script =
        '''
\$ProgressPreference = 'SilentlyContinue'
try {
  \$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('${_psQuote(caPath)}')
  Write-Output \$cert.Thumbprint
} catch { exit 2 }
''';
    final result = await _runPowerShell(script);
    if (result.exitCode != 0) return null;
    for (final line in const LineSplitter().convert(result.stdout.toString())) {
      final value = line.trim();
      if (RegExp(r'^[0-9A-Fa-f]{40,64}$').hasMatch(value)) return value;
    }
    return null;
  }

  Future<ProcessResult> _runPowerShell(String script) {
    final encoded = base64.encode(_utf16le(script));
    return _run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ]);
  }

  /// PowerShell's `-EncodedCommand` expects base64 of UTF-16LE code units.
  static Uint8List _utf16le(String value) {
    final bytes = Uint8List(value.length * 2);
    for (var i = 0; i < value.length; i++) {
      final unit = value.codeUnitAt(i);
      bytes[i * 2] = unit & 0xff;
      bytes[i * 2 + 1] = unit >> 8;
    }
    return bytes;
  }

  static String _psQuote(String value) => value.replaceAll("'", "''");

  static String _processDetail(ProcessResult result, String fallback) {
    final stderr = result.stderr.toString().trim();
    if (stderr.isNotEmpty) return stderr;
    final stdout = result.stdout.toString().trim();
    return stdout.isNotEmpty ? stdout : fallback;
  }
}
