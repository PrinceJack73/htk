import 'dart:async';

import 'package:flutter/widgets.dart';

import 'design/tokens.dart';
import 'screens/live_capture_screen.dart';
import 'src/daemon/daemon_supervisor.dart';
import 'src/platform/app_shell.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();

  // Native menu-bar shell: no-op on non-macOS or when the Runner side is
  // missing, so the app still runs in tests and dev builds.
  final shell = AppShell();
  final supervisor = DaemonSupervisor();
  unawaited(shell.init());

  // Self-contained startup: adopt a daemon that is already listening, or spawn
  // the bundled `Contents/Resources/bin/htk`. The screen retries its first
  // connect when the supervisor reports the daemon ready.
  unawaited(supervisor.ensureRunning());

  runApp(HtkApp(appShell: shell, daemonSupervisor: supervisor));
}

/// Live app root: reads traffic from the daemon.
///
/// Deliberately a [WidgetsApp] rather than `MaterialApp`: HTK2 has no Material
/// surface anywhere in the product. The static Phase 0 design lives in
/// `lib/design_main.dart` and is used only by the golden test.
class HtkApp extends StatelessWidget {
  const HtkApp({super.key, this.appShell, this.daemonSupervisor});

  final AppShell? appShell;
  final DaemonSupervisor? daemonSupervisor;

  @override
  Widget build(BuildContext context) {
    return WidgetsApp(
      title: 'HTK',
      color: const Color(0xFF0A0B0D),
      debugShowCheckedModeBanner: false,
      builder: (context, child) {
        return HtkThemeScope(
          brightness: Brightness.dark,
          child: DefaultTextStyle(
            style: HtkType.body.copyWith(color: const Color(0xFFE8EAED)),
            child: LiveCaptureScreen(
              appShell: appShell,
              daemonSupervisor: daemonSupervisor,
            ),
          ),
        );
      },
    );
  }
}
