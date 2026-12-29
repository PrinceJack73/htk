import 'dart:io';

import 'package:flutter/services.dart';

/// Capability probe result. On-device capture is Android 10+ only.
class CaptureCapabilities {
  const CaptureCapabilities({
    required this.android,
    required this.supported,
    this.manualCaInstall = false,
    this.message,
  });

  final bool android;
  final bool supported;

  /// Android 11+ refuses app-initiated CA installs, so the app exports the
  /// certificate and the user installs it from Settings.
  final bool manualCaInstall;
  final String? message;
}

enum VpnRuntimeState { disabled, starting, active, error, unsupported }

class VpnRuntimeStatus {
  const VpnRuntimeStatus({
    required this.state,
    this.supported = true,
    this.manualCaInstall = false,
    this.error,
    this.port,
  });

  static const disabled = VpnRuntimeStatus(state: VpnRuntimeState.disabled);

  final VpnRuntimeState state;

  /// False on Android 9 and older, where `Builder.setHttpProxy` is missing.
  /// The native status reports this even while the service is stopped.
  final bool supported;

  /// Android 11+ needs the user to install the CA from Settings.
  final bool manualCaInstall;
  final String? error;
  final int? port;

  bool get isActive => state == VpnRuntimeState.active;
}

/// Result of making the desktop CA installable.
class CaInstallResult {
  const CaInstallResult({required this.manual, this.file});

  /// True when Android requires the user to install the CA from Settings.
  final bool manual;

  /// User-visible file path when the CA was exported to Downloads.
  final String? file;
}

/// An app on this phone, as shown on the desktop.
class ConnectionApp {
  const ConnectionApp({required this.id, required this.label});

  final String id;
  final String label;
}

class CapturePlatformException implements Exception {
  const CapturePlatformException(this.message, {this.cause});

  final String message;
  final Object? cause;

  @override
  String toString() => message;
}

/// Android VpnService + CA installer bridge. Faked in tests.
abstract class CapturePlatform {
  bool get isAndroid;

  Future<CaptureCapabilities> capabilities();
  Future<void> ensureVpnPermission();
  Future<void> startVpn(int port);
  Future<void> stopVpn();
  Future<VpnRuntimeStatus> vpnStatus();
  Future<String> cacheDirectory();

  /// The app that connected to the local proxy, or null when unknown.
  Future<ConnectionApp?> appForConnection(int clientPort, int proxyPort);
  Future<CaInstallResult> installCaCertificate(String path);

  /// Whether exactly this CA is in Android's user trust store.
  Future<bool> isCaInstalled(String pem);

  /// Opens the Android Settings page used to install a user CA.
  Future<void> openCaSettings();
}

/// Method-channel implementation backed by `MainActivity`/`HtkVpnService`.
class MethodChannelCapturePlatform implements CapturePlatform {
  const MethodChannelCapturePlatform({
    MethodChannel channel = const MethodChannel('htk/capture'),
    bool? isAndroidOverride,
  }) : _channel = channel,
       _isAndroidOverride = isAndroidOverride;

  final MethodChannel _channel;
  final bool? _isAndroidOverride;

  @override
  bool get isAndroid => _isAndroidOverride ?? Platform.isAndroid;

  @override
  Future<CaptureCapabilities> capabilities() async {
    if (!isAndroid) {
      return const CaptureCapabilities(
        android: false,
        supported: false,
        message:
            'On-device capture is Android only for now. Remote capture '
            'and the live session view keep working on iOS.',
      );
    }
    try {
      final status = await vpnStatus();
      if (!status.supported || status.state == VpnRuntimeState.unsupported) {
        return const CaptureCapabilities(
          android: true,
          supported: false,
          message:
              'On-device capture needs Android 10 (API 29) or newer. Android '
              '9 and older cannot redirect apps to the local proxy, so capture '
              'is disabled on this device. Remote sessions still work.',
        );
      }
      return CaptureCapabilities(
        android: true,
        supported: true,
        manualCaInstall: status.manualCaInstall,
      );
    } on Object catch (error) {
      return CaptureCapabilities(
        android: true,
        supported: false,
        message: _messageFor(error),
      );
    }
  }

  @override
  Future<void> ensureVpnPermission() async {
    try {
      final granted = await _channel.invokeMethod<bool>('ensureVpnPermission');
      if (granted != true) {
        throw const CapturePlatformException(
          'VPN permission was not granted. Enable phone capture and accept '
          'the Android VPN prompt.',
        );
      }
    } on CapturePlatformException {
      rethrow;
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
    }
  }

  @override
  Future<void> startVpn(int port) async {
    try {
      await _channel.invokeMethod<void>('startVpn', {'port': port});
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
    }
  }

  @override
  Future<void> stopVpn() async {
    try {
      await _channel.invokeMethod<void>('stopVpn');
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
    }
  }

  @override
  Future<VpnRuntimeStatus> vpnStatus() async {
    try {
      final raw = await _channel.invokeMethod<Map<Object?, Object?>>(
        'vpnStatus',
      );
      if (raw == null) return VpnRuntimeStatus.disabled;
      final state = switch (raw['state']) {
        'starting' => VpnRuntimeState.starting,
        'active' => VpnRuntimeState.active,
        'error' => VpnRuntimeState.error,
        'unsupported' => VpnRuntimeState.unsupported,
        _ => VpnRuntimeState.disabled,
      };
      final port = raw['port'];
      return VpnRuntimeStatus(
        state: state,
        supported: raw['supported'] != false,
        manualCaInstall: raw['manualCaInstall'] == true,
        error: raw['error'] is String ? raw['error'] as String : null,
        port: port is int ? port : null,
      );
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
    }
  }

  @override
  Future<ConnectionApp?> appForConnection(int clientPort, int proxyPort) async {
    try {
      final raw = await _channel.invokeMethod<Map<Object?, Object?>>(
        'appForConnection',
        {'clientPort': clientPort, 'proxyPort': proxyPort},
      );
      final id = raw?['id'];
      if (id is! String || id.isEmpty) return null;
      final label = raw?['label'];
      return ConnectionApp(id: id, label: label is String ? label : '');
    } on Object {
      // Capture works without it.
      return null;
    }
  }

  @override
  Future<String> cacheDirectory() async {
    try {
      final path = await _channel.invokeMethod<String>('cacheDirectory');
      if (path == null || path.isEmpty) {
        throw const CapturePlatformException(
          'Android did not provide a cache directory for the CA file.',
        );
      }
      return path;
    } on CapturePlatformException {
      rethrow;
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
    }
  }

  @override
  Future<CaInstallResult> installCaCertificate(String path) async {
    try {
      final raw = await _channel.invokeMethod<Map<Object?, Object?>>(
        'installCaCertificate',
        {'path': path},
      );
      return CaInstallResult(
        manual: raw?['manual'] == true,
        file: raw?['file'] is String ? raw!['file'] as String : null,
      );
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
    }
  }

  @override
  Future<bool> isCaInstalled(String pem) async {
    try {
      return await _channel.invokeMethod<bool>('isCaInstalled', {'pem': pem}) ??
          false;
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
    }
  }

  @override
  Future<void> openCaSettings() async {
    try {
      await _channel.invokeMethod<void>('openCaSettings');
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
    }
  }

  String _messageFor(Object error) {
    if (error is PlatformException) {
      final detail = error.message?.trim();
      if (detail != null && detail.isNotEmpty) return detail;
    }
    if (error is MissingPluginException) {
      return 'This build does not include Android capture support.';
    }
    return 'Android capture is unavailable: $error';
  }
}
