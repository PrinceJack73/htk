/// Appearance preference for the desktop shell.
///
/// The design system already defines a dark and a light palette; this owns
/// which one is active and persists the choice in `~/.htk/ui.json`.
/// `system` follows the macOS appearance reported by the platform.
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter/widgets.dart';

import '../../design/tokens.dart';
import '../platform/platform_paths.dart';

/// Theme choice surfaced in Settings and the rail toggle.
enum AppThemeMode {
  system('system', 'System', 'Follow the desktop appearance'),
  dark('dark', 'Dark', 'Obsidian & Signal (default)'),
  light('light', 'Light', 'High-contrast daylight palette');

  const AppThemeMode(this.id, this.label, this.description);

  final String id;
  final String label;
  final String description;

  static AppThemeMode parse(Object? raw) {
    final value = raw?.toString().trim().toLowerCase();
    return switch (value) {
      'dark' => AppThemeMode.dark,
      'light' => AppThemeMode.light,
      'system' || 'auto' => AppThemeMode.system,
      _ => AppThemeMode.system,
    };
  }
}

/// Reads and writes `{"theme":"dark"}` under `~/.htk/ui.json`.
///
/// Missing or malformed files fall back to [AppThemeMode.system]; a failed
/// write is reported to the caller but never breaks the running UI.
class AppearanceStore {
  AppearanceStore({String? path}) : path = path ?? defaultPath();

  final String path;

  static String defaultPath() {
    final home = userHomeDirectory;
    if (home == null) return '.htk/ui.json';
    return '$home${Platform.pathSeparator}.htk${Platform.pathSeparator}ui.json';
  }

  AppThemeMode load() {
    try {
      final file = File(path);
      if (!file.existsSync()) return AppThemeMode.system;
      final decoded = jsonDecode(file.readAsStringSync());
      if (decoded is! Map) return AppThemeMode.system;
      return AppThemeMode.parse(decoded['theme']);
    } catch (_) {
      return AppThemeMode.system;
    }
  }

  Future<void> save(AppThemeMode mode) async {
    final file = File(path);
    await file.parent.create(recursive: true);
    final temporary = File('$path.tmp');
    await temporary.writeAsString(
      '${const JsonEncoder.withIndent('  ').convert({'theme': mode.id})}\n',
      flush: true,
    );
    await temporary.rename(file.path);
  }
}

/// Current appearance choice. Notifies so the app root can rebuild the
/// [HtkThemeScope] without restarting.
class AppearanceController extends ChangeNotifier {
  AppearanceController({AppThemeMode mode = AppThemeMode.system, this.store}) {
    _mode = mode;
  }

  final AppearanceStore? store;
  AppThemeMode _mode = AppThemeMode.system;
  Object? _saveError;

  AppThemeMode get mode => _mode;

  /// Last persistence failure, if any. The mode still applies for the session.
  Object? get saveError => _saveError;

  /// Resolve [mode] against the platform appearance.
  Brightness resolve(Brightness platform) => switch (_mode) {
    AppThemeMode.dark => Brightness.dark,
    AppThemeMode.light => Brightness.light,
    AppThemeMode.system => platform,
  };

  Future<void> setMode(AppThemeMode next) async {
    if (_mode == next) return;
    _mode = next;
    _saveError = null;
    notifyListeners();
    final store = this.store;
    if (store == null) return;
    try {
      await store.save(next);
    } catch (error) {
      _saveError = error;
      notifyListeners();
    }
  }

  /// Quick toggle used by the rail button: switch to the opposite of what is
  /// currently visible, which also leaves `system` for an explicit choice.
  Future<void> toggle(Brightness platform) => setMode(
    resolve(platform) == Brightness.dark
        ? AppThemeMode.light
        : AppThemeMode.dark,
  );
}

/// Provides the resolved [HtkTheme] for [child] and rebuilds when the
/// appearance preference or the platform brightness changes.
class HtkThemeHost extends StatelessWidget {
  const HtkThemeHost({
    super.key,
    required this.appearance,
    required this.child,
  });

  final AppearanceController appearance;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: appearance,
      builder: (context, _) {
        final platform =
            MediaQuery.maybePlatformBrightnessOf(context) ?? Brightness.dark;
        final brightness = appearance.resolve(platform);
        final palette = HtkPalettes.of(brightness);
        return HtkThemeScope(
          brightness: brightness,
          child: DefaultTextStyle(
            style: HtkType.body.copyWith(color: palette.textPrimary),
            child: child,
          ),
        );
      },
    );
  }
}
