/// Bridge to the native desktop shell: status/tray item, login item,
/// close-to-tray preferences and OS credential storage.
///
/// The app is a plain Flutter app, so every native capability is optional: on
/// unsupported platforms, in tests, or when the native side is missing the
/// wrapper degrades to a no-op with `available == false`.
library;

import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// Actions the native menu sends to Dart.
enum AppShellAction { pause, resume, toggleProxy, openWindow, quit }

@immutable
class AppShellState {
  const AppShellState({
    this.available = false,
    this.launchAtLogin = false,
    this.launchAtLoginSupported = false,
    this.menuBarMode = false,
    this.closeToTray = false,
    this.recording = false,
    this.pausedCount = 0,
    this.systemProxy = false,
  });

  /// The native shell answered; the prefs below are meaningful.
  final bool available;

  /// `SMAppService.mainApp` reports the app as a login item.
  final bool launchAtLogin;

  /// False on macOS < 13, where `SMAppService` does not exist.
  final bool launchAtLoginSupported;

  /// Dock icon hidden; the status item is the primary entry point.
  final bool menuBarMode;

  /// Red close button hides the window instead of quitting.
  final bool closeToTray;

  final bool recording;
  final int pausedCount;
  final bool systemProxy;

  AppShellState copyWith({
    bool? available,
    bool? launchAtLogin,
    bool? launchAtLoginSupported,
    bool? menuBarMode,
    bool? closeToTray,
    bool? recording,
    int? pausedCount,
    bool? systemProxy,
  }) => AppShellState(
    available: available ?? this.available,
    launchAtLogin: launchAtLogin ?? this.launchAtLogin,
    launchAtLoginSupported:
        launchAtLoginSupported ?? this.launchAtLoginSupported,
    menuBarMode: menuBarMode ?? this.menuBarMode,
    closeToTray: closeToTray ?? this.closeToTray,
    recording: recording ?? this.recording,
    pausedCount: pausedCount ?? this.pausedCount,
    systemProxy: systemProxy ?? this.systemProxy,
  );

  @override
  bool operator ==(Object other) =>
      other is AppShellState &&
      other.available == available &&
      other.launchAtLogin == launchAtLogin &&
      other.launchAtLoginSupported == launchAtLoginSupported &&
      other.menuBarMode == menuBarMode &&
      other.closeToTray == closeToTray &&
      other.recording == recording &&
      other.pausedCount == pausedCount &&
      other.systemProxy == systemProxy;

  @override
  int get hashCode => Object.hash(
    available,
    launchAtLogin,
    launchAtLoginSupported,
    menuBarMode,
    closeToTray,
    recording,
    pausedCount,
    systemProxy,
  );
}

/// Indirection over [MethodChannel] so tests can answer without a platform.
abstract class AppShellTransport {
  Future<Object?> invokeMethod(String method, [Object? arguments]);

  void setMethodCallHandler(Future<Object?> Function(MethodCall call)? handler);
}

class MethodChannelAppShellTransport implements AppShellTransport {
  MethodChannelAppShellTransport([MethodChannel? channel])
    : _channel = channel ?? const MethodChannel(channelName);

  static const String channelName = 'htk/shell';
  final MethodChannel _channel;

  @override
  Future<Object?> invokeMethod(String method, [Object? arguments]) =>
      _channel.invokeMethod<Object?>(method, arguments);

  @override
  void setMethodCallHandler(
    Future<Object?> Function(MethodCall call)? handler,
  ) => _channel.setMethodCallHandler(handler);
}

class AppShell extends ChangeNotifier {
  AppShell({AppShellTransport? transport, bool? isMacOS, bool? isWindows})
    : _transport = transport ?? MethodChannelAppShellTransport(),
      _isMacOS = isMacOS ?? (!kIsWeb && Platform.isMacOS),
      // Passing an explicit isMacOS (the existing test seam) keeps the wrapper
      // inert unless `true`, so tests stay deterministic on every host.
      _isWindows =
          isWindows ?? (isMacOS == null && !kIsWeb && Platform.isWindows) {
    _transport?.setMethodCallHandler(_handleNativeCall);
  }

  /// A wrapper that never talks to a platform (tests, Linux/Windows).
  AppShell.unavailable()
    : _transport = null,
      _isMacOS = false,
      _isWindows = false;

  final AppShellTransport? _transport;
  final bool _isMacOS;
  final bool _isWindows;

  bool get _nativeSupported => _isMacOS || _isWindows;

  AppShellState _state = const AppShellState();
  bool _initialized = false;

  AppShellState get state => _state;

  /// True when the native shell answered and the options can be shown.
  bool get available => _state.available;

  /// True when the OS credential bridge is expected to exist (macOS Keychain
  /// or Windows Credential Manager). Older builds without the bridge return
  /// null/false from the calls below.
  bool get canStoreSecrets => _nativeSupported;

  /// Only macOS has a menu-bar (Dock-hidden) mode; Windows keeps its taskbar
  /// button, so Settings hides that toggle there.
  bool get supportsMenuBarMode => _isMacOS;

  /// Read one secret from the OS credential store.
  Future<String?> secretGet(String account) async {
    if (!_nativeSupported) return null;
    try {
      final result = await _transport!.invokeMethod('secretGet', {
        'account': account,
      });
      return result is String && result.isNotEmpty ? result : null;
    } on MissingPluginException {
      return null;
    } on PlatformException {
      return null;
    }
  }

  /// Store or replace one API secret. Returns false when unavailable.
  Future<bool> secretSet(String account, String value) async {
    if (!_nativeSupported) return false;
    try {
      final result = await _transport!.invokeMethod('secretSet', {
        'account': account,
        'value': value,
      });
      return result is bool ? result : true;
    } on MissingPluginException {
      return false;
    } on PlatformException {
      return false;
    }
  }

  /// Delete one API secret. Missing items count as success.
  Future<bool> secretDelete(String account) async {
    if (!_nativeSupported) return false;
    try {
      final result = await _transport!.invokeMethod('secretDelete', {
        'account': account,
      });
      return result is bool ? result : true;
    } on MissingPluginException {
      return false;
    } on PlatformException {
      return false;
    }
  }

  /// Invoked for menu actions; the screen routes them to its own commands.
  void Function(AppShellAction action)? onAction;

  Future<void> init() async {
    if (!_nativeSupported || _initialized) return;
    _initialized = true;
    await refresh();
  }

  /// Re-read the native state (menu toggles, login item).
  Future<void> refresh() async {
    if (!_nativeSupported) return;
    try {
      final result = await _transport!.invokeMethod('init');
      _applyMap(result);
    } on MissingPluginException {
      // Native side not installed (e.g. an older Runner build).
    } on PlatformException {
      // Treat as unavailable rather than crashing the app.
    }
  }

  Future<void> setLaunchAtLogin(bool enabled) async {
    if (!_nativeSupported || !_state.launchAtLoginSupported) {
      _setState(_state.copyWith(launchAtLogin: enabled));
      return;
    }
    await _setNativeFlag('setLaunchAtLogin', enabled);
  }

  Future<void> setMenuBarMode(bool enabled) async {
    if (!_nativeSupported) {
      _setState(_state.copyWith(menuBarMode: enabled));
      return;
    }
    await _setNativeFlag('setMenuBarMode', enabled);
  }

  Future<void> setCloseToTray(bool enabled) async {
    if (!_nativeSupported) {
      _setState(_state.copyWith(closeToTray: enabled));
      return;
    }
    await _setNativeFlag('setCloseToTray', enabled);
  }

  /// Push capture state for the menu title and paused-count badge.
  Future<void> updateCapture({
    bool? recording,
    int? pausedCount,
    bool? systemProxy,
  }) async {
    final next = _state.copyWith(
      recording: recording,
      pausedCount: pausedCount,
      systemProxy: systemProxy,
    );
    if (next == _state) return;
    _setState(next);
    if (!_nativeSupported) return;
    try {
      await _transport!.invokeMethod('updateStatus', {
        'recording': next.recording,
        'paused': next.pausedCount,
        'systemProxy': next.systemProxy,
      });
    } on MissingPluginException {
      // No native shell.
    } on PlatformException {
      // Menu state is cosmetic; never surface it to the user.
    }
  }

  /// Match the native window chrome (title bar, menus) to the app palette.
  /// `system` clears the override so macOS follows its own appearance.
  Future<void> setAppearance(String appearance) async {
    if (!_nativeSupported) return;
    await _invokeQuietly('setAppearance', {'appearance': appearance});
  }

  /// Tell the native first-frame watchdog that Flutter rendered its first
  /// frame, so it does not force a redraw.
  Future<void> appReady() async {
    if (!_nativeSupported) return;
    await _invokeQuietly('appReady');
  }

  Future<void> openWindow() async {
    if (!_nativeSupported) return;
    await _invokeQuietly('openWindow');
  }

  /// Ask the native shell to terminate the app. The exit handler on the screen
  /// has already stopped the owned daemon at this point.
  Future<void> terminateApp() async {
    if (!_nativeSupported) return;
    await _invokeQuietly('quit');
  }

  Future<void> _setNativeFlag(String method, bool enabled) async {
    // Optimistic so the toggle responds immediately; the native reply and any
    // later state push replace it with the real value.
    _setState(_switchFlag(method, enabled));
    try {
      final result = await _transport!.invokeMethod(method, {
        'enabled': enabled,
      });
      if (result is Map) {
        _applyMap(result);
      } else if (result is bool) {
        _setState(_switchFlag(method, result));
      }
    } on MissingPluginException {
      _setState(_state.copyWith(available: false));
    } on PlatformException {
      // Revert to what the shell last told us.
      await refresh();
    }
  }

  AppShellState _switchFlag(String method, bool enabled) => switch (method) {
    'setLaunchAtLogin' => _state.copyWith(launchAtLogin: enabled),
    'setMenuBarMode' => _state.copyWith(menuBarMode: enabled),
    'setCloseToTray' => _state.copyWith(closeToTray: enabled),
    _ => _state,
  };

  Future<Object?> _handleNativeCall(MethodCall call) async {
    switch (call.method) {
      case 'action':
        final action = _parseAction(call.arguments);
        if (action != null) onAction?.call(action);
      case 'state':
        _applyMap(call.arguments);
    }
    return null;
  }

  static AppShellAction? _parseAction(Object? arguments) {
    final name = arguments is String
        ? arguments
        : arguments is Map
        ? arguments['action']
        : null;
    return switch (name) {
      'pause' => AppShellAction.pause,
      'resume' => AppShellAction.resume,
      'toggleProxy' => AppShellAction.toggleProxy,
      'openWindow' => AppShellAction.openWindow,
      'quit' => AppShellAction.quit,
      _ => null,
    };
  }

  void _applyMap(Object? value) {
    if (value is! Map) return;
    bool flag(String key, bool fallback) {
      final raw = value[key];
      return raw is bool ? raw : fallback;
    }

    _setState(
      AppShellState(
        available: true,
        launchAtLogin: flag('launchAtLogin', _state.launchAtLogin),
        launchAtLoginSupported: flag(
          'launchAtLoginSupported',
          _state.launchAtLoginSupported,
        ),
        menuBarMode: flag('menuBarMode', _state.menuBarMode),
        closeToTray: flag('closeToTray', _state.closeToTray),
        recording: flag('recording', _state.recording),
        pausedCount: switch (value['paused']) {
          final int count => count,
          _ => _state.pausedCount,
        },
        systemProxy: flag('systemProxy', _state.systemProxy),
      ),
    );
  }

  Future<void> _invokeQuietly(String method, [Object? arguments]) async {
    try {
      await _transport!.invokeMethod(method, arguments);
    } on MissingPluginException {
      // No native shell.
    } on PlatformException {
      // Nothing to do: these are best-effort window commands.
    }
  }

  void _setState(AppShellState next) {
    if (next == _state) return;
    _state = next;
    notifyListeners();
  }
}
