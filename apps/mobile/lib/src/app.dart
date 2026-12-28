import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';

import 'capture/capture_platform.dart';
import 'capture/companion_capture_source.dart';
import 'capture/phone_capture_controller.dart';
import 'design/brand.dart';
import 'design/tokens.dart';
import 'pairing/deep_link.dart';
import 'screens/home_screen.dart';
import 'screens/pair_screen.dart';
import 'state/companion_controller.dart';
import 'storage/companion_store.dart';

/// Design-system theme for the few framework surfaces we still use
/// (Navigator, dialogs, text selection). Widgets paint themselves.
ThemeData buildHtkTheme(HtkPalette c) {
  final scheme = ColorScheme.dark(
    primary: c.signal,
    onPrimary: c.canvas,
    secondary: c.info,
    onSecondary: c.canvas,
    surface: c.surface,
    onSurface: c.textPrimary,
    error: c.danger,
    onError: c.canvas,
    outline: c.hairline,
  );
  return ThemeData(
    useMaterial3: true,
    brightness: Brightness.dark,
    colorScheme: scheme,
    scaffoldBackgroundColor: c.canvas,
    canvasColor: c.canvas,
    fontFamily: HtkType.ui,
    splashFactory: NoSplash.splashFactory,
    highlightColor: Colors.transparent,
    hoverColor: c.raised,
    dividerColor: c.hairline,
    textSelectionTheme: TextSelectionThemeData(
      cursorColor: c.signal,
      selectionColor: c.signal.withValues(alpha: 0.25),
      selectionHandleColor: c.signal,
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: c.overlay,
      surfaceTintColor: Colors.transparent,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.all(HtkRadius.panel),
        side: BorderSide(color: Color(0xFF24282F)),
      ),
    ),
    pageTransitionsTheme: const PageTransitionsTheme(
      builders: {
        TargetPlatform.android: FadeForwardsPageTransitionsBuilder(),
        TargetPlatform.iOS: FadeForwardsPageTransitionsBuilder(),
      },
    ),
  );
}

class HtkCompanionApp extends StatefulWidget {
  const HtkCompanionApp({
    super.key,
    this.controller,
    this.captureController,
    this.startController = true,
    this.linkSource,
  });

  final CompanionController? controller;
  final PhoneCaptureController? captureController;
  final bool startController;

  /// External `htk://pair` link delivery. Defaults to the platform channel.
  final PairingLinkSource? linkSource;

  @override
  State<HtkCompanionApp> createState() => _HtkCompanionAppState();
}

class _HtkCompanionAppState extends State<HtkCompanionApp>
    with WidgetsBindingObserver {
  late final CompanionController _controller;
  late final PhoneCaptureController _capture;
  late final bool _ownsController;
  late final PairingLinkSource _links;
  String? _pendingPairLink;
  late final bool _ownsCapture;

  @override
  void initState() {
    super.initState();
    _ownsController = widget.controller == null;
    _controller =
        widget.controller ?? CompanionController(store: SecureCompanionStore());
    _links = widget.linkSource ?? PlatformPairingLinkSource();
    _ownsCapture = widget.captureController == null;
    _capture =
        widget.captureController ??
        PhoneCaptureController(
          source: CompanionCaptureSource(_controller),
          platform: const MethodChannelCapturePlatform(),
          connectionState: _controller,
        );
    WidgetsBinding.instance.addObserver(this);
    unawaited(_links.start(_onPairLink));
    if (widget.startController) {
      _controller.start();
    }
    unawaited(_capture.initialize());
  }

  void _onPairLink(String link) {
    if (!mounted) return;
    setState(() => _pendingPairLink = link);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_links.dispose());
    if (_ownsCapture) _capture.dispose();
    if (_ownsController) _controller.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _controller.onAppResumed();
      unawaited(_capture.refreshStatus());
      unawaited(_capture.refreshCaStatus());
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = HtkPalettes.dark;
    return HtkThemeScope(
      brightness: Brightness.dark,
      child: MaterialApp(
        title: 'HTK Companion',
        debugShowCheckedModeBanner: false,
        theme: buildHtkTheme(palette),
        darkTheme: buildHtkTheme(palette),
        themeMode: ThemeMode.dark,
        home: AnnotatedRegion<SystemUiOverlayStyle>(
          value: SystemUiOverlayStyle(
            statusBarColor: Colors.transparent,
            statusBarIconBrightness: Brightness.light,
            statusBarBrightness: Brightness.dark,
            systemNavigationBarColor: palette.surface,
            systemNavigationBarIconBrightness: Brightness.light,
          ),
          child: ListenableBuilder(
            listenable: _controller,
            builder: (context, _) {
              return switch (_controller.status) {
                CompanionStatus.starting => const _Splash(),
                CompanionStatus.unpaired ||
                CompanionStatus.revoked ||
                CompanionStatus.pairing => PairScreen(
                  controller: _controller,
                  initialLink: _pendingPairLink,
                ),
                CompanionStatus.connecting ||
                CompanionStatus.connected ||
                CompanionStatus.reconnecting ||
                CompanionStatus.offline => HomeScreen(
                  controller: _controller,
                  capture: _capture,
                ),
              };
            },
          ),
        ),
      ),
    );
  }
}

class _Splash extends StatelessWidget {
  const _Splash();

  @override
  Widget build(BuildContext context) {
    final c = HtkTheme.of(context).c;
    return ColoredBox(
      color: c.canvas,
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            HtkMark(size: 64),
            const SizedBox(height: HtkSpace.x4),
            Text(
              'HTK Companion',
              style: HtkType.title.copyWith(color: c.textPrimary),
            ),
            const SizedBox(height: HtkSpace.x4),
            SizedBox(
              width: 20,
              height: 20,
              child: CircularProgressIndicator(strokeWidth: 2, color: c.signal),
            ),
          ],
        ),
      ),
    );
  }
}
