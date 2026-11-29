import 'dart:async';
import 'dart:io';

import 'package:flutter/widgets.dart';

import 'design/tokens.dart';
import 'screens/live_capture_screen.dart';
import 'src/daemon/daemon_supervisor.dart';
import 'src/diagnostics/app_log.dart';
import 'src/platform/app_shell.dart';
import 'src/ui/appearance.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  installStartupDiagnostics();
  appendAppLog('app start (${Platform.resolvedExecutable})');

  // Native menu-bar shell: no-op on non-macOS or when the Runner side is
  // missing, so the app still runs in tests and dev builds.
  final shell = AppShell();
  final supervisor = DaemonSupervisor();
  final store = AppearanceStore();
  final appearance = AppearanceController(mode: store.load(), store: store);
  unawaited(shell.init());

  // Self-contained startup: adopt a daemon that is already listening, or spawn
  // the bundled `Contents/Resources/bin/htk`. The screen retries its first
  // connect when the supervisor reports the daemon ready.
  unawaited(supervisor.ensureRunning());

  runApp(
    HtkApp(
      appShell: shell,
      daemonSupervisor: supervisor,
      appearance: appearance,
    ),
  );
  WidgetsBinding.instance.addPostFrameCallback((_) {
    appendAppLog('first frame rendered');
    unawaited(shell.appReady());
  });
}

/// Live app root: reads traffic from the daemon.
///
/// Deliberately a [WidgetsApp] rather than `MaterialApp`: HTK2 has no Material
/// surface anywhere in the product. The static Phase 0 design lives in
/// `lib/design_main.dart` and is used only by the golden test.
class HtkApp extends StatefulWidget {
  const HtkApp({
    super.key,
    this.appShell,
    this.daemonSupervisor,
    this.appearance,
    this.home,
  });

  final AppShell? appShell;
  final DaemonSupervisor? daemonSupervisor;

  /// Appearance preference. A default (system) controller is created when
  /// omitted, which keeps tests and tooling free of `~/.htk` file access.
  final AppearanceController? appearance;

  /// Overrides the routed content (tests/embedding). Production mounts the
  /// capture screen inside the Navigator so overlays (tooltips, pickers) have
  /// an Overlay ancestor; [WidgetsApp.builder] would sit above it instead.
  final Widget? home;

  @override
  State<HtkApp> createState() => _HtkAppState();
}

class _HtkAppState extends State<HtkApp> {
  late final AppearanceController _appearance =
      widget.appearance ?? AppearanceController();

  @override
  void dispose() {
    if (widget.appearance == null) _appearance.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: _appearance,
      builder: (context, _) {
        final platform =
            WidgetsBinding.instance.platformDispatcher.platformBrightness;
        final palette = HtkPalettes.of(_appearance.resolve(platform));
        return WidgetsApp(
          title: 'HTK',
          color: palette.canvas,
          debugShowCheckedModeBanner: false,
          onGenerateRoute: (settings) => PageRouteBuilder<void>(
            settings: settings,
            pageBuilder: (context, _, _) => HtkThemeHost(
              appearance: _appearance,
              child:
                  widget.home ??
                  LiveCaptureScreen(
                    appShell: widget.appShell,
                    daemonSupervisor: widget.daemonSupervisor,
                    appearance: _appearance,
                  ),
            ),
          ),
        );
      },
    );
  }
}
