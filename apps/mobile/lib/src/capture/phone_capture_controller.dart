import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';

import '../connection/errors.dart';
import 'capture_platform.dart';
import 'local_http_proxy.dart';
import 'proxy_tunnel.dart';

enum CapturePhase {
  probing,
  unsupported,
  idle,
  starting,
  active,
  stopping,
  error,
}

enum CaptureCaState {
  unknown,
  fetching,
  promptOpened,
  manualInstall,
  installed,
  error,
}

/// Writes the fetched PEM to the app cache before the Android installer opens.
typedef CaFileWriter = Future<void> Function(String path, String pem);

/// Owns the phone-local proxy and the Android proxy-only VpnService.
///
/// Enable order is deliberate: the proxy must be listening before Android is
/// told about it, so the first request after the VPN comes up cannot race a
/// missing listener. Disable is the reverse: stop the VPN, then the proxy.
class PhoneCaptureController extends ChangeNotifier {
  PhoneCaptureController({
    required CaptureTunnelSource source,
    required CapturePlatform platform,
    Listenable? connectionState,
    this.maxConcurrentTunnels = 64,
    Duration? statusPollInterval = const Duration(seconds: 2),
    Duration linkCheckInterval = const Duration(seconds: 5),
    Duration vpnStartTimeout = const Duration(seconds: 8),
    Duration vpnPollInterval = const Duration(milliseconds: 120),
    CaFileWriter? writeCaFile,
    CaptureProxy Function()? proxyFactory,
  }) : _source = source,
       _platform = platform,
       _connectionState = connectionState,
       _statusPollInterval = statusPollInterval,
       _linkCheckInterval = linkCheckInterval,
       _vpnStartTimeout = vpnStartTimeout,
       _vpnPollInterval = vpnPollInterval,
       _writeCaFile = writeCaFile ?? _writeCaFileDefault,
       _proxyFactory =
           proxyFactory ??
           (() => LocalHttpProxy(
             source: source,
             maxConcurrentTunnels: maxConcurrentTunnels,
             appForConnection: platform.appForConnection,
           )) {
    _wasConnected = source.isConnected;
    _connectionState?.addListener(_onConnectionChanged);
  }

  final CaptureTunnelSource _source;
  final CapturePlatform _platform;
  final Listenable? _connectionState;
  final int maxConcurrentTunnels;
  final Duration? _statusPollInterval;
  final Duration _linkCheckInterval;
  final Duration _vpnStartTimeout;
  final Duration _vpnPollInterval;
  final CaFileWriter _writeCaFile;
  final CaptureProxy Function() _proxyFactory;

  CaptureCapabilities? _capabilities;
  CapturePhase _phase = CapturePhase.probing;
  CaptureCaState _caState = CaptureCaState.unknown;
  CaptureProxy? _proxy;
  int? _proxyPort;
  VpnRuntimeStatus _vpn = VpnRuntimeStatus.disabled;
  String? _lastError;
  String? _notice;
  String? _caPath;
  String? _caFileName;
  String? _caFingerprint;
  bool _initialized = false;
  bool _disposed = false;
  int _generation = 0;
  Timer? _poll;
  Timer? _linkCheck;
  bool _checkingLink = false;
  bool _wasConnected = false;

  bool get isAndroid => _platform.isAndroid;
  bool get isSupported => _capabilities?.supported == true;
  bool get manualCaInstall => _capabilities?.manualCaInstall == true;
  bool get isChecking => _phase == CapturePhase.probing;
  CapturePhase get phase => _phase;
  CaptureCaState get caState => _caState;
  String? get lastError => _lastError;
  String? get notice => _notice;
  String? get caPath => _caPath;

  /// Name of the certificate file saved to Downloads, once saved.
  String? get caFileName => _caFileName;
  String? get caFingerprint => _caFingerprint;
  int? get proxyPort => _proxyPort;
  String get proxyAddress =>
      _proxyPort == null ? '127.0.0.1:—' : '127.0.0.1:$_proxyPort';
  bool get proxyRunning => _proxy?.isRunning == true;
  int get activeTunnels => _proxy?.activeTunnels ?? 0;
  bool get vpnActive => _vpn.isActive;
  VpnRuntimeState get vpnState => _vpn.state;
  String? get vpnError => _vpn.error;
  bool get isActive => _phase == CapturePhase.active;
  bool get isBusy =>
      _phase == CapturePhase.starting || _phase == CapturePhase.stopping;
  bool get canEnable =>
      isSupported &&
      !isBusy &&
      _phase != CapturePhase.active &&
      _source.isConnected;
  bool get desktopConnected => _source.isConnected;

  /// Probes Android support. Safe to call more than once.
  Future<void> initialize() async {
    if (_initialized) return;
    _initialized = true;
    final capabilities = await _platform.capabilities();
    if (_disposed) return;
    _capabilities = capabilities;
    if (capabilities.supported) {
      _phase = CapturePhase.idle;
    } else {
      _phase = CapturePhase.unsupported;
      _notice = capabilities.message;
    }
    notifyListeners();
    unawaited(refreshCaStatus());
  }

  /// Starts the local proxy, then the Android proxy-only VPN.
  Future<void> enable() async {
    if (_disposed || isActive || isBusy) return;
    await initialize();
    if (_disposed) return;
    final capabilities = _capabilities;
    if (capabilities?.supported != true) {
      _lastError =
          capabilities?.message ??
          'On-device capture needs Android 10 (API 29) or newer.';
      _phase = CapturePhase.unsupported;
      notifyListeners();
      return;
    }
    if (!_source.isConnected) {
      _lastError =
          'Connect to the desktop before enabling phone capture. The desktop '
          'must be paired with remote access running.';
      _notice = null;
      notifyListeners();
      return;
    }

    final generation = ++_generation;
    _phase = CapturePhase.starting;
    _lastError = null;
    _notice = null;
    _caState = _caState == CaptureCaState.error
        ? CaptureCaState.unknown
        : _caState;
    notifyListeners();

    CaptureProxy? proxy;
    try {
      await _platform.ensureVpnPermission();
      if (_superseded(generation)) return;

      proxy = _proxyFactory();
      final port = await proxy.start();
      if (_superseded(generation)) {
        await proxy.stop();
        return;
      }
      _proxy = proxy;
      _proxyPort = port;
      notifyListeners();

      await _platform.startVpn(port);
      if (_superseded(generation)) return;

      final status = await _awaitVpnActive();
      if (_superseded(generation)) return;
      _vpn = status;
      if (!status.isActive) {
        throw CapturePlatformException(
          status.error ??
              'Android did not start the VPN. Check that no other VPN is '
                  'active and try again.',
        );
      }

      _phase = CapturePhase.active;
      _lastError = null;
      _startPolling();
      notifyListeners();
    } on Object catch (error) {
      if (proxy != null && identical(_proxy, proxy)) {
        await proxy.stop();
        _proxy = null;
        _proxyPort = null;
      }
      try {
        await _platform.stopVpn();
      } on Object {
        // Best effort; the start error is the useful one.
      }
      if (_superseded(generation) || _disposed) return;
      _vpn = VpnRuntimeStatus(
        state: VpnRuntimeState.error,
        error: _describe(error),
      );
      _phase = CapturePhase.error;
      _lastError = _describe(error);
      notifyListeners();
    }
  }

  /// Stops the VPN, then the local proxy. Safe when already idle.
  Future<void> disable({String? notice}) async {
    await _teardown(notice: notice, error: null);
  }

  /// Checks the VPN is still alive. Called by a timer while active and by the
  /// UI when the app resumes.
  Future<void> refreshStatus() async {
    if (_disposed || _phase != CapturePhase.active) return;
    try {
      final status = await _platform.vpnStatus();
      if (_disposed || _phase != CapturePhase.active) return;
      _vpn = status;
      if (status.state == VpnRuntimeState.active) {
        notifyListeners();
        return;
      }
      if (status.state == VpnRuntimeState.starting) {
        notifyListeners();
        return;
      }
      final reason = status.error?.trim();
      await _teardown(
        notice: (reason == null || reason.isEmpty)
            ? 'Phone capture stopped because Android turned off the VPN.'
            : 'Phone capture stopped: $reason',
        error: null,
      );
    } on Object catch (error) {
      await _teardown(
        notice: 'Phone capture stopped: ${_describe(error)}',
        error: null,
      );
    }
  }

  /// Fetches the desktop CA and makes it installable: Android 10 opens the
  /// KeyChain installer, while Android 11+ exports it to Downloads and opens
  /// Settings because the OS refuses app-initiated CA installs.
  Future<void> installCaCertificate() async {
    if (_disposed) return;
    await initialize();
    if (_disposed) return;
    if (!isSupported) {
      _caState = CaptureCaState.error;
      _lastError =
          _capabilities?.message ??
          'CA installation is available on Android 10 or newer only.';
      notifyListeners();
      return;
    }
    if (!_source.isConnected) {
      _caState = CaptureCaState.error;
      _lastError = 'Connect to the desktop before fetching its CA certificate.';
      notifyListeners();
      return;
    }

    _caState = CaptureCaState.fetching;
    _lastError = null;
    notifyListeners();
    try {
      final pem = (await _source.fetchCaCertificatePem()).trim();
      if (!pem.contains('-----BEGIN CERTIFICATE-----') ||
          !pem.contains('-----END CERTIFICATE-----')) {
        throw const CapturePlatformException(
          'The desktop returned an invalid CA certificate.',
        );
      }
      final directory = await _platform.cacheDirectory();
      final file = File('$directory/htk-ca.pem');
      await _writeCaFile(file.path, '$pem\n');
      _caPath = file.path;
      _caFingerprint = _pemFingerprint(pem);
      final result = await _platform.installCaCertificate(file.path);
      if (_disposed) return;
      if (result.manual) {
        _caFileName = result.file?.split('/').last;
        _caState = CaptureCaState.manualInstall;
        _notice =
            'CA saved to ${result.file ?? 'Downloads'}. Settings is open: go '
            'to Encryption & credentials → Install a certificate → CA '
            'certificate, then pick the saved file.';
      } else {
        _caState = CaptureCaState.promptOpened;
        _notice =
            'Android opened the certificate installer. Choose "CA '
            'certificate", confirm the warning, and install it as a user CA.';
      }
      notifyListeners();
    } on Object catch (error) {
      if (_disposed) return;
      _caState = CaptureCaState.error;
      _lastError = _describe(error);
      notifyListeners();
    }
  }

  /// Checks whether Android already trusts this desktop's CA. Runs on connect
  /// and when the app resumes, because the user installs it from Settings.
  Future<void> refreshCaStatus() async {
    if (_disposed || !isSupported || !_source.isConnected) return;
    final bool installed;
    try {
      final pem = (await _source.fetchCaCertificatePem()).trim();
      installed = await _platform.isCaInstalled(pem);
    } on Object {
      return; // Unknown is not worth an error; the install button still works.
    }
    if (_disposed || _caState == CaptureCaState.fetching) return;
    if (installed && _caState != CaptureCaState.installed) {
      if (_caState == CaptureCaState.error) _lastError = null;
      _caState = CaptureCaState.installed;
      _notice = null;
      notifyListeners();
    } else if (!installed && _caState == CaptureCaState.installed) {
      _caState = CaptureCaState.unknown;
      notifyListeners();
    }
  }

  /// Reopens Android Settings for the manual user-CA flow (Android 11+).
  Future<void> openCaSettings() async {
    if (_disposed) return;
    try {
      await _platform.openCaSettings();
    } on Object catch (error) {
      if (_disposed) return;
      _lastError = _describe(error);
      notifyListeners();
    }
  }

  Future<VpnRuntimeStatus> _awaitVpnActive() async {
    final deadline = DateTime.now().add(_vpnStartTimeout);
    var status = await _platform.vpnStatus();
    while (status.state == VpnRuntimeState.starting ||
        status.state == VpnRuntimeState.disabled) {
      if (DateTime.now().isAfter(deadline)) return status;
      await Future<void>.delayed(_vpnPollInterval);
      status = await _platform.vpnStatus();
    }
    return status;
  }

  Future<void> _teardown({
    required String? notice,
    required String? error,
  }) async {
    if (_disposed) return;
    if (_phase == CapturePhase.unsupported) return;
    _generation++;
    _stopPolling();
    _phase = CapturePhase.stopping;
    notifyListeners();

    Object? stopError;
    try {
      await _platform.stopVpn();
    } on Object catch (failure) {
      stopError = failure;
    }
    _vpn = VpnRuntimeStatus(
      state: VpnRuntimeState.disabled,
      error: stopError == null ? null : _describe(stopError),
    );

    final proxy = _proxy;
    _proxy = null;
    _proxyPort = null;
    if (proxy != null) {
      try {
        await proxy.stop();
      } on Object catch (failure) {
        stopError ??= failure;
      }
    }

    if (_disposed) return;
    _phase = stopError == null ? CapturePhase.idle : CapturePhase.error;
    _lastError = error ?? (stopError == null ? null : _describe(stopError));
    _notice = notice;
    notifyListeners();
  }

  void _onConnectionChanged() {
    if (_disposed) return;
    final connected = _source.isConnected;
    if (connected && !_wasConnected) unawaited(refreshCaStatus());
    _wasConnected = connected;
    if (connected) return;
    if (_phase != CapturePhase.active && _phase != CapturePhase.starting) {
      return;
    }
    scheduleMicrotask(() {
      if (_disposed || _source.isConnected) return;
      if (_phase != CapturePhase.active && _phase != CapturePhase.starting) {
        return;
      }
      unawaited(
        _teardown(
          notice:
              'Phone capture stopped because the desktop connection '
              'closed. Reconnect, then enable it again.',
          error: null,
        ),
      );
    });
  }

  bool _superseded(int generation) => _disposed || generation != _generation;

  void _startPolling() {
    _stopPolling();
    final interval = _statusPollInterval;
    if (interval == null) return;
    _poll = Timer.periodic(interval, (_) => unawaited(refreshStatus()));
    _linkCheck = Timer.periodic(
      _linkCheckInterval,
      (_) => unawaited(_checkLink()),
    );
  }

  void _stopPolling() {
    _poll?.cancel();
    _poll = null;
    _linkCheck?.cancel();
    _linkCheck = null;
  }

  Future<void> _checkLink() async {
    if (_checkingLink) return;
    _checkingLink = true;
    try {
      await _source.checkLink();
    } finally {
      _checkingLink = false;
    }
  }

  String _describe(Object error) {
    if (error is CapturePlatformException) return error.message;
    if (error is ProxyTunnelException) return error.message;
    if (error is CompanionException) return error.message;
    if (error is TimeoutException) {
      return 'The desktop did not answer in time. Check the connection and '
          'try again.';
    }
    return 'Phone capture failed. Check the desktop connection and try again.';
  }

  static String _pemFingerprint(String pem) {
    final body = pem
        .replaceAll('-----BEGIN CERTIFICATE-----', '')
        .replaceAll('-----END CERTIFICATE-----', '')
        .replaceAll(RegExp(r'\s'), '');
    final digest = sha256.convert(base64Decode(body));
    return [
      for (final byte in digest.bytes)
        byte.toRadixString(16).padLeft(2, '0').toUpperCase(),
    ].join(':');
  }

  static Future<void> _writeCaFileDefault(String path, String pem) =>
      File(path).writeAsString(pem, flush: true);

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    _stopPolling();
    _connectionState?.removeListener(_onConnectionChanged);
    final proxy = _proxy;
    _proxy = null;
    _proxyPort = null;
    if (proxy != null) unawaited(proxy.stop());
    unawaited(
      _platform.stopVpn().catchError((Object _) {
        // The activity/service may already be gone.
      }),
    );
    super.dispose();
  }
}
