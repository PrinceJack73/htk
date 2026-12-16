/// Locate and launch the HTK daemon for the desktop app.
///
/// A GUI app inherits a minimal PATH, so the usual install locations are
/// probed explicitly. `HTK_BIN` overrides everything.
library;

import 'dart:io';

import '../platform/platform_paths.dart';

class DaemonLaunchResult {
  const DaemonLaunchResult({required this.started, required this.message});

  final bool started;
  final String message;
}

List<String> daemonBinaryCandidates({
  Map<String, String>? environment,
  String? home,
}) {
  final env = environment ?? Platform.environment;
  final homeDir = home ?? homeDirectoryFrom(env) ?? '';
  final windowsPaths =
      RegExp(r'^[A-Za-z]:[/\\]').hasMatch(homeDir) ||
      (homeDir.isEmpty && Platform.isWindows) ||
      (!homeDir.startsWith('/') && homeDir.contains(r'\'));
  if (windowsPaths) {
    final separator = r'\';
    final localAppData = env['LOCALAPPDATA']?.trim() ?? '';
    final programFiles = env['ProgramFiles']?.trim() ?? '';
    return [
      if ((env['HTK_BIN'] ?? '').trim().isNotEmpty) env['HTK_BIN']!.trim(),
      if (homeDir.isNotEmpty)
        '$homeDir$separator.cargo${separator}bin${separator}htk.exe',
      if (homeDir.isNotEmpty)
        '$homeDir$separator.cargo${separator}bin${separator}htk',
      if (localAppData.isNotEmpty)
        '$localAppData${separator}Programs${separator}HTK${separator}htk.exe',
      if (programFiles.isNotEmpty)
        '$programFiles${separator}HTK${separator}htk.exe',
    ];
  }
  return [
    if ((env['HTK_BIN'] ?? '').trim().isNotEmpty) env['HTK_BIN']!.trim(),
    if (homeDir.isNotEmpty) '$homeDir/.cargo/bin/htk',
    '/opt/homebrew/bin/htk',
    '/usr/local/bin/htk',
    '/usr/bin/htk',
  ];
}

String? findDaemonBinary({Map<String, String>? environment, String? home}) {
  for (final candidate in daemonBinaryCandidates(
    environment: environment,
    home: home,
  )) {
    if (File(candidate).existsSync()) return candidate;
  }
  return null;
}

/// Start a TCP daemon unless one already answers on the port.
Future<DaemonLaunchResult> launchDaemon({
  String? host,
  int? port,
  Duration timeout = const Duration(seconds: 8),
}) async {
  final environment = Platform.environment;
  host ??= environment['HTK_DAEMON_HOST'] ?? '127.0.0.1';
  port ??= int.tryParse(environment['HTK_DAEMON_PORT'] ?? '') ?? 8090;

  if (await daemonPortOpen(host, port)) {
    return DaemonLaunchResult(
      started: true,
      message: 'A daemon is already listening on $host:$port.',
    );
  }

  final binary = findDaemonBinary();
  if (binary == null) {
    return const DaemonLaunchResult(
      started: false,
      message:
          'Could not find the htk binary. Set HTK_BIN, or start '
          '`htk daemon --grpc 127.0.0.1:8090` yourself.',
    );
  }

  try {
    await Process.start(
      binary,
      ['daemon', '--grpc', '$host:$port'],
      mode: ProcessStartMode.detached,
      runInShell: false,
    );
  } catch (exception) {
    return DaemonLaunchResult(
      started: false,
      message: 'Could not start $binary: $exception',
    );
  }

  final deadline = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(deadline)) {
    if (await daemonPortOpen(host, port)) {
      return DaemonLaunchResult(
        started: true,
        message: 'Daemon started on $host:$port.',
      );
    }
    await Future<void>.delayed(const Duration(milliseconds: 150));
  }
  return DaemonLaunchResult(
    started: false,
    message:
        'Started $binary, but nothing is listening on $host:$port yet. '
        'Check ~/.htk/daemon.log or run it in a terminal.',
  );
}

Future<bool> daemonPortOpen(String host, int port) async {
  try {
    final socket = await Socket.connect(
      host,
      port,
      timeout: const Duration(milliseconds: 250),
    );
    socket.destroy();
    return true;
  } catch (_) {
    return false;
  }
}
