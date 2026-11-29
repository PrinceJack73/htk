/// Design tokens for the HTK Companion — "Obsidian & Signal", mobile subset.
///
/// Adapted from `apps/desktop/lib/design/tokens.dart` (source of truth:
/// `docs/design/tokens.json`). The companion does not import the desktop
/// package; this file is the only place colours, spacing, radii, motion and
/// type may be defined.
library;

import 'package:flutter/widgets.dart';

/// Palette for one brightness.
class HtkPalette {
  const HtkPalette({
    required this.canvas,
    required this.surface,
    required this.raised,
    required this.overlay,
    required this.hairline,
    required this.borderStrong,
    required this.textPrimary,
    required this.textSecondary,
    required this.textTertiary,
    required this.signal,
    required this.signalDim,
    required this.info,
    required this.warn,
    required this.danger,
    required this.get,
    required this.post,
    required this.put,
    required this.delete,
    required this.patch,
    required this.other,
  });

  final Color canvas;
  final Color surface;
  final Color raised;
  final Color overlay;
  final Color hairline;
  final Color borderStrong;
  final Color textPrimary;
  final Color textSecondary;
  final Color textTertiary;
  final Color signal;
  final Color signalDim;
  final Color info;
  final Color warn;
  final Color danger;
  final Color get;
  final Color post;
  final Color put;
  final Color delete;
  final Color patch;
  final Color other;

  Color forMethod(String method) => switch (method.toUpperCase()) {
    'GET' || 'HEAD' => get,
    'POST' => post,
    'PUT' => put,
    'DELETE' => delete,
    'PATCH' => patch,
    _ => other,
  };

  /// Server status classes: 2xx signal, 3xx info, 4xx warn, 5xx danger.
  Color forStatus(int status) {
    if (status >= 100 && status < 200) return info;
    if (status >= 500) return danger;
    if (status >= 400) return warn;
    if (status >= 300) return info;
    if (status >= 200) return signal;
    return textSecondary;
  }
}

const _dark = HtkPalette(
  canvas: Color(0xFF0A0B0D),
  surface: Color(0xFF111317),
  raised: Color(0xFF171A20),
  overlay: Color(0xFF1C2027),
  hairline: Color(0xFF24282F),
  borderStrong: Color(0xFF333941),
  textPrimary: Color(0xFFE8EAED),
  textSecondary: Color(0xFF9BA3AF),
  textTertiary: Color(0xFF6B7280),
  signal: Color(0xFFC8F751),
  signalDim: Color(0xFF2A3312),
  info: Color(0xFF6EA8FE),
  warn: Color(0xFFF5B65C),
  danger: Color(0xFFF26D6D),
  get: Color(0xFF6EA8FE),
  post: Color(0xFFC8F751),
  put: Color(0xFFF5B65C),
  delete: Color(0xFFF26D6D),
  patch: Color(0xFFC4A5FF),
  other: Color(0xFF9BA3AF),
);

const _light = HtkPalette(
  canvas: Color(0xFFF7F8FA),
  surface: Color(0xFFFFFFFF),
  raised: Color(0xFFF2F4F7),
  overlay: Color(0xFFFFFFFF),
  hairline: Color(0xFFE4E7EC),
  borderStrong: Color(0xFFC9CFD8),
  textPrimary: Color(0xFF10131A),
  textSecondary: Color(0xFF5A6270),
  textTertiary: Color(0xFF8A93A0),
  signal: Color(0xFF4F7A00),
  signalDim: Color(0xFFEDF6D8),
  info: Color(0xFF2563EB),
  warn: Color(0xFFB45309),
  danger: Color(0xFFDC2626),
  get: Color(0xFF2563EB),
  post: Color(0xFF4F7A00),
  put: Color(0xFFB45309),
  delete: Color(0xFFDC2626),
  patch: Color(0xFF7C3AED),
  other: Color(0xFF5A6270),
);

/// Palette lookup shared by the theme scope and app-level chrome.
abstract final class HtkPalettes {
  static const HtkPalette dark = _dark;
  static const HtkPalette light = _light;

  static HtkPalette of(Brightness brightness) =>
      brightness == Brightness.dark ? dark : light;
}

/// Space scale (4 px grid).
abstract final class HtkSpace {
  static const double x1 = 4;
  static const double x2 = 8;
  static const double x3 = 12;
  static const double x4 = 16;
  static const double x5 = 24;
  static const double x6 = 32;
  static const double x7 = 48;
}

/// Corner radii.
abstract final class HtkRadius {
  static const Radius control = Radius.circular(8);
  static const Radius panel = Radius.circular(12);
  static const Radius pill = Radius.circular(4);
}

/// Mobile chrome metrics. Every interactive target is at least
/// [touchTarget] square.
abstract final class HtkSize {
  static const double touchTarget = 48;
  static const double row = 68;
  static const double appBar = 56;
  static const double bottomBar = 64;
  static const double icon = 20;
  static const double iconLarge = 28;
  static const double maxContentWidth = 720;
  static const double input = 52;
}

/// Motion.
abstract final class HtkMotion {
  static const Duration quick = Duration(milliseconds: 120);
  static const Duration panel = Duration(milliseconds: 180);
  static const Curve curve = Curves.easeOutCubic;
}

/// Typography.
abstract final class HtkType {
  static const String ui = 'Inter';
  static const String displayFamily = 'InterDisplay';
  static const String data = 'JetBrainsMono';

  static const TextStyle label = TextStyle(
    fontFamily: ui,
    fontSize: 11,
    height: 14 / 11,
    fontWeight: FontWeight.w500,
    letterSpacing: 0.4,
  );

  static const TextStyle body = TextStyle(
    fontFamily: ui,
    fontSize: 14,
    height: 20 / 14,
    fontWeight: FontWeight.w400,
    letterSpacing: -0.1,
  );

  static const TextStyle bodyMedium = TextStyle(
    fontFamily: ui,
    fontSize: 14,
    height: 20 / 14,
    fontWeight: FontWeight.w500,
    letterSpacing: -0.1,
  );

  static const TextStyle title = TextStyle(
    fontFamily: ui,
    fontSize: 17,
    height: 22 / 17,
    fontWeight: FontWeight.w600,
    letterSpacing: -0.2,
  );

  static const TextStyle display = TextStyle(
    fontFamily: displayFamily,
    fontSize: 26,
    height: 32 / 26,
    fontWeight: FontWeight.w600,
    letterSpacing: -0.4,
  );

  static const TextStyle dataStyle = TextStyle(
    fontFamily: data,
    fontSize: 12.5,
    height: 18 / 12.5,
    fontWeight: FontWeight.w400,
  );

  static const TextStyle numeric = TextStyle(
    fontFamily: data,
    fontSize: 12,
    height: 16 / 12,
    fontWeight: FontWeight.w500,
    fontFeatures: [FontFeature.tabularFigures()],
  );

  static const TextStyle pill = TextStyle(
    fontFamily: data,
    fontSize: 10,
    height: 13 / 10,
    fontWeight: FontWeight.w500,
    letterSpacing: 0.3,
  );
}

/// Resolves the palette for the current brightness and exposes it via
/// [HtkTheme.of]. Deliberately not a Material theme.
class HtkTheme extends InheritedWidget {
  const HtkTheme({
    super.key,
    required this.palette,
    required this.brightness,
    required super.child,
  });

  final HtkPalette palette;
  final Brightness brightness;

  static HtkTheme of(BuildContext context) {
    final theme = context.dependOnInheritedWidgetOfExactType<HtkTheme>();
    assert(theme != null, 'No HtkTheme found in context');
    return theme!;
  }

  HtkPalette get c => palette;

  @override
  bool updateShouldNotify(HtkTheme oldWidget) =>
      oldWidget.palette != palette || oldWidget.brightness != brightness;
}

/// Root theme provider.
class HtkThemeScope extends StatelessWidget {
  const HtkThemeScope({
    super.key,
    required this.brightness,
    required this.child,
  });

  final Brightness brightness;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return HtkTheme(
      palette: HtkPalettes.of(brightness),
      brightness: brightness,
      child: child,
    );
  }
}
