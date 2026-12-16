/// Minimal local startup/error log.
///
/// The packaged app has no console attached when launched from Finder, so a
/// blank or failed window used to leave no evidence. This writes a small,
/// bounded log under `~/.htk/app.log` that the user can attach to a bug report.
library;

import 'dart:io';

import 'package:flutter/widgets.dart';

import '../platform/platform_paths.dart';

const int appLogMaxBytes = 512 * 1024;

String get appLogPath {
  final home = userHomeDirectory;
  if (home == null || home.isEmpty) return 'htk-app.log';
  return '$home${Platform.pathSeparator}.htk${Platform.pathSeparator}app.log';
}

/// Append one timestamped line; never throws and never blocks startup on IO.
void appendAppLog(String message) {
  try {
    final file = File(appLogPath);
    if (file.existsSync() && file.lengthSync() > appLogMaxBytes) {
      final rotated = File('$appLogPath.1');
      if (rotated.existsSync()) rotated.deleteSync();
      file.renameSync(rotated.path);
    }
    file.parent.createSync(recursive: true);
    file.writeAsStringSync(
      '${DateTime.now().toUtc().toIso8601String()} $message\n',
      mode: FileMode.append,
      flush: true,
    );
  } catch (_) {
    // Diagnostics must never break the app.
  }
}

/// Install framework/platform error handlers and a visible fallback widget.
void installStartupDiagnostics() {
  FlutterError.onError = (details) {
    appendAppLog(
      'FlutterError: ${details.exceptionAsString()}\n'
      '${details.stack ?? StackTrace.empty}',
    );
    FlutterError.presentError(details);
  };
  WidgetsBinding.instance.platformDispatcher.onError = (error, stack) {
    appendAppLog('PlatformError: $error\n$stack');
    return true;
  };
  ErrorWidget.builder = (details) => StartupErrorView(details);
}

/// Shown instead of a blank/grey window when a widget fails to build.
class StartupErrorView extends StatelessWidget {
  const StartupErrorView(this.details, {super.key});

  final FlutterErrorDetails details;

  @override
  Widget build(BuildContext context) {
    final message = details.exceptionAsString();
    return Directionality(
      textDirection: TextDirection.ltr,
      child: ColoredBox(
        color: const Color(0xFF0A0B0D),
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 720),
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'HTK hit a startup error',
                    style: TextStyle(
                      color: Color(0xFFE8EAED),
                      fontSize: 18,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 8),
                  const Text(
                    'The window could not render. The details below are also '
                    'written to ~/.htk/app.log.',
                    style: TextStyle(color: Color(0xFF9BA3AF), fontSize: 13),
                  ),
                  const SizedBox(height: 16),
                  Text(
                    message.length > 2000
                        ? '${message.substring(0, 2000)}…'
                        : message,
                    style: const TextStyle(
                      color: Color(0xFFF26D6D),
                      fontFamily: 'Menlo',
                      fontSize: 12,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
