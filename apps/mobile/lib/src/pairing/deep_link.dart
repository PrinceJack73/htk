import 'package:flutter/services.dart';

/// Delivers `htk://pair?...` links opened from outside the app (QR scanner,
/// `simctl openurl`, `adb shell am start -d …`) to the pairing form.
abstract class PairingLinkSource {
  /// Starts listening. [onLink] may be called with the launch URL and again for
  /// every link received while the app is running.
  Future<void> start(void Function(String link) onLink);

  Future<void> dispose();
}

/// Platform channel implemented by `AppDelegate.swift` (iOS) and
/// `MainActivity.kt` (Android). No plugin dependency: the channel only carries
/// the launch URL and subsequent `openURL` events.
class PlatformPairingLinkSource implements PairingLinkSource {
  static const MethodChannel channel = MethodChannel('htk/companion/links');

  void Function(String link)? _onLink;
  bool _started = false;

  @override
  Future<void> start(void Function(String link) onLink) async {
    if (_started) return;
    _started = true;
    _onLink = onLink;
    channel.setMethodCallHandler((call) async {
      if (call.method == 'link') _deliver(call.arguments);
      return null;
    });
    try {
      final initial = await channel.invokeMethod<String>('getInitialLink');
      _deliver(initial);
      // Tells the host that the Dart handler is installed, so a link that
      // arrived during startup is flushed instead of dropped.
      await channel.invokeMethod<void>('ready');
    } on MissingPluginException {
      // Unit tests and desktop hosts have no native handler; deep links are
      // simply unavailable there.
    } on PlatformException {
      // A host that cannot provide links must not break manual pairing.
    }
  }

  void _deliver(Object? value) {
    if (value is! String) return;
    final link = value.trim();
    if (link.isEmpty) return;
    _onLink?.call(link);
  }

  @override
  Future<void> dispose() async {
    if (!_started) return;
    _started = false;
    _onLink = null;
    channel.setMethodCallHandler(null);
  }
}

/// In-memory source for tests and previews.
class MemoryPairingLinkSource implements PairingLinkSource {
  void Function(String link)? _onLink;
  final List<String> received = [];

  bool get isStarted => _onLink != null;

  @override
  Future<void> start(void Function(String link) onLink) async {
    _onLink = onLink;
  }

  /// Simulates the OS opening [link].
  void open(String link) {
    received.add(link);
    _onLink?.call(link);
  }

  @override
  Future<void> dispose() async {
    _onLink = null;
  }
}
