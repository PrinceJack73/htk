import 'dart:io';

import 'package:flutter/services.dart';

/// Capability probe result. On-device capture is Android 10+ only.
class CaptureCapabilities {
  const CaptureCapabilities({
    required this.android,
    required this.supported,
    this.message,
  });

  final bool android;
  final bool supported;
  final String? message;
}

enum VpnRuntimeState { disabled, starting, active, error, unsupported }

class VpnRuntimeStatus {
  const VpnRuntimeStatus({
    required this.state,
    this.error,
    this.port,
  });

  static const disabled = VpnRuntimeStatus(state: VpnRuntimeState.disabled);

  final VpnRuntimeState state;
  final String? error;
  final int? port;

  bool get isActive => state == VpnRuntimeState.active;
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
  Future<void> installCaCertificate(String path);
}

/// Method-channel implementation backed by `MainActivity`/`HtkVpnService`.
class MethodChannelCapturePlatform implements CapturePlatform {
  const MethodChannelCapturePlatform({
    MethodChannel channel = const MethodChannel('htk/capture'),
  }) : _channel = channel;

  final MethodChannel _channel;

  @override
  bool get isAndroid => Platform.isAndroid;

  @override
  Future<CaptureCapabilities> capabilities() async {
    if (!isAndroid) {
      return const CaptureCapabilities(
        android: false,
        supported: false,
        message: 'On-device capture is Android only for now. Remote capture '
            'and the live session view keep working on iOS.',
      );
    }
    try {
      final status = await vpnStatus();
      if (status.state == VpnRuntimeState.unsupported) {
        return const CaptureCapabilities(
          android: true,
          supported: false,
          message: 'On-device capture needs Android 10 (API 29) or newer.',
        );
      }
      return const CaptureCapabilities(android: true, supported: true);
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
        error: raw['error'] is String ? raw['error'] as String : null,
        port: port is int ? port : null,
      );
    } on Object catch (error) {
      throw CapturePlatformException(_messageFor(error), cause: error);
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
  Future<void> installCaCertificate(String path) async {
    try {
      await _channel.invokeMethod<void>('installCaCertificate', {
        'path': path,
      });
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
