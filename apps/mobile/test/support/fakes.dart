import 'dart:async';
import 'dart:typed_data';

import 'package:htk_companion/src/capture/capture_platform.dart';
import 'package:htk_companion/src/capture/local_http_proxy.dart';
import 'package:htk_companion/src/capture/proxy_tunnel.dart';
import 'package:htk_companion/src/connection/companion_client.dart';
import 'package:htk_companion/src/model/models.dart';
import 'package:htk_companion/src/pairing/pairing_gateway.dart';
import 'package:htk_companion/src/pairing/pairing_link.dart';
import 'package:htk_companion/src/proto/htk.pb.dart';
import 'package:htk_companion/src/storage/companion_store.dart';

const testCaPem = '''-----BEGIN CERTIFICATE-----
TUlJQg==
-----END CERTIFICATE-----''';

StoredCompanion testCompanion({
  String host = '192.0.2.10',
  int port = 8091,
  String fingerprint =
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  String token = 'test-token-not-a-real-secret',
}) {
  return StoredCompanion(
    host: host,
    port: port,
    fingerprint: fingerprint,
    certificatePem:
        '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
    token: token,
    deviceId: 'device-1',
    deviceName: 'Test iPhone',
    pairedAt: DateTime.utc(2026, 11, 29, 10),
  );
}

SessionInfo testSession({
  String id = 'session-1',
  String name = 'Desktop capture',
  SessionPhase phase = SessionPhase.recording,
  int requestCount = 4,
  int bytes = 2048,
}) {
  return SessionInfo(
    id: id,
    name: name,
    startedAt: DateTime.utc(2026, 11, 29, 10),
    endedAt: null,
    phase: phase,
    requestCount: requestCount,
    bytesCaptured: bytes,
  );
}

ExchangeView testExchange({
  String id = 'exchange-1',
  String method = 'GET',
  String url = 'https://api.example.com/v1/items?limit=2',
  int status = 200,
  int responseBytes = 34,
}) {
  return ExchangeView(
    id: id,
    method: method,
    url: url,
    status: status,
    startedAt: DateTime.utc(2026, 11, 29, 10, 1, 2),
    durationMs: 128,
    requestBodyBytes: 0,
    responseBodyBytes: responseBytes,
    tls: true,
    httpVersion: 'h2',
    completed: true,
    requestHeaders: const [
      HeaderEntry(name: 'accept', value: 'application/json'),
      HeaderEntry(name: 'authorization', value: 'secret', sensitive: true),
    ],
    responseHeaders: const [
      HeaderEntry(name: 'content-type', value: 'application/json'),
    ],
    responseBody: const BodyRefInfo(blobId: 'blob-1', size: 34),
  );
}

class FakeCompanionClient implements CompanionClient {
  FakeCompanionClient({
    List<SessionInfo>? sessions,
    Map<String, ExchangePage>? pages,
    Uint8List? blobBytes,
  }) : sessions = sessions ?? [testSession()],
       pages = pages ?? {},
       blobBytes = blobBytes ?? Uint8List.fromList([123, 125]);

  List<SessionInfo> sessions;
  Map<String, ExchangePage> pages;
  Uint8List blobBytes;
  Object? listError;
  Object? exchangesError;
  Object? blobError;
  Object? pauseError;
  Object? tunnelError;
  Object? caError;
  Object? searchError;
  Object? exportError;
  ProxyTunnel Function()? tunnelFactory;
  String caPem = testCaPem;
  Uint8List harBytes = Uint8List.fromList([123, 125]);
  Future<ExchangePage> Function()? searchHandler;
  ExchangePage searchResult = const ExchangePage(exchanges: [], total: 0);
  final StreamController<CaptureEvent> _events =
      StreamController<CaptureEvent>.broadcast();

  int listCalls = 0;
  int eventsCalls = 0;
  int pauseCalls = 0;
  int resumeCalls = 0;
  int closeCalls = 0;
  int blobCalls = 0;
  int tunnelCalls = 0;
  int caCalls = 0;
  int searchCalls = 0;
  int exportCalls = 0;
  final List<ProxyTunnel> tunnels = [];
  final List<String> blobRequests = [];
  final List<String> searchQueries = [];
  final List<String> searchSessionIds = [];
  final List<String> searchMethods = [];
  final List<int> searchStatusClasses = [];
  final List<String> searchHostContains = [];
  final List<int> searchOffsets = [];
  final List<int> searchLimits = [];
  final List<String> exportedSessionIds = [];
  bool closed = false;

  void emit(CaptureEvent event) => _events.add(event);
  void emitError(Object error) => _events.addError(error);
  Future<void> endStream() => _events.close();

  @override
  Future<List<SessionInfo>> listSessions({int limit = 50}) async {
    listCalls++;
    final error = listError;
    if (error != null) throw error;
    return sessions;
  }

  @override
  Future<ExchangePage> sessionExchanges(
    String sessionId, {
    int offset = 0,
    int limit = 200,
  }) async {
    final error = exchangesError;
    if (error != null) throw error;
    return pages[sessionId] ?? const ExchangePage(exchanges: [], total: 0);
  }

  @override
  Stream<CaptureEvent> events({
    required String sessionId,
    int fromSequence = 0,
  }) {
    eventsCalls++;
    return _events.stream;
  }

  @override
  Future<void> pauseSession(String sessionId) async {
    pauseCalls++;
    final error = pauseError;
    if (error != null) throw error;
  }

  @override
  Future<void> resumeSession(String sessionId) async {
    resumeCalls++;
  }

  @override
  Future<Uint8List> getBlobRange(
    String blobId, {
    int offset = 0,
    int length = 0,
  }) async {
    blobCalls++;
    blobRequests.add('$blobId:$offset:$length');
    final error = blobError;
    if (error != null) throw error;
    if (length > 0 && length < blobBytes.length) {
      return Uint8List.sublistView(blobBytes, 0, length);
    }
    return blobBytes;
  }

  @override
  Future<ExchangePage> searchExchanges(
    String query, {
    String sessionId = '',
    String method = '',
    int statusClass = 0,
    String hostContains = '',
    int offset = 0,
    int limit = 100,
  }) async {
    searchCalls++;
    searchQueries.add(query);
    searchSessionIds.add(sessionId);
    searchMethods.add(method);
    searchStatusClasses.add(statusClass);
    searchHostContains.add(hostContains);
    searchOffsets.add(offset);
    searchLimits.add(limit);
    final error = searchError;
    if (error != null) throw error;
    final handler = searchHandler;
    if (handler != null) return handler();
    return searchResult;
  }

  @override
  Future<Uint8List> exportSession(String sessionId) async {
    exportCalls++;
    exportedSessionIds.add(sessionId);
    final error = exportError;
    if (error != null) throw error;
    return harBytes;
  }

  @override
  Future<void> close() async {
    closeCalls++;
    closed = true;
    for (final tunnel in tunnels) {
      await tunnel.dispose();
    }
    await _events.close();
  }

  @override
  Future<ProxyTunnel> openProxyTunnel() async {
    tunnelCalls++;
    final error = tunnelError;
    if (error != null) throw error;
    final tunnel = tunnelFactory?.call() ?? FakeProxyTunnel(echo: true);
    tunnels.add(tunnel);
    return tunnel;
  }

  @override
  Future<String> getCaCertificatePem() async {
    caCalls++;
    final error = caError;
    if (error != null) throw error;
    return caPem;
  }
}

/// A fake tunnel. With [echo], every sent chunk is returned to the client,
/// which makes byte-exact proxy relay tests simple.
class FakeProxyTunnel implements ProxyTunnel {
  FakeProxyTunnel({this.echo = false, this.closeIncomingOnClose = true});

  final bool echo;
  final bool closeIncomingOnClose;
  final StreamController<Uint8List> _incoming = StreamController<Uint8List>();
  final BytesBuilder received = BytesBuilder(copy: true);
  final Completer<void> _done = Completer<void>();
  bool closed = false;
  bool disposed = false;

  @override
  Stream<Uint8List> get incoming => _incoming.stream;

  @override
  Future<void> get done => _done.future;

  @override
  Future<void> send(List<int> data) async {
    if (disposed) throw const ProxyTunnelException('closed');
    received.add(data);
    if (echo) addToClient(data);
  }

  void addToClient(List<int> data) {
    if (!_incoming.isClosed) {
      _incoming.add(Uint8List.fromList(data));
    }
  }

  void fail(Object error) {
    if (!_incoming.isClosed) _incoming.addError(error);
    _finish();
  }

  Future<void> _finish() async {
    if (!_incoming.isClosed) await _incoming.close();
    if (!_done.isCompleted) _done.complete();
  }

  @override
  Future<void> close() async {
    closed = true;
    if (closeIncomingOnClose) await _finish();
  }

  @override
  Future<void> dispose() async {
    disposed = true;
    await _finish();
  }
}

class FakeCaptureTunnelSource implements CaptureTunnelSource {
  FakeCaptureTunnelSource({this.connected = true, this.caPem = testCaPem});

  bool connected;
  String caPem;
  Object? tunnelError;
  Object? caError;
  ProxyTunnel Function()? tunnelFactory;
  void Function()? onCheckLink;

  @override
  Future<void> checkLink() async => onCheckLink?.call();

  int openCalls = 0;
  int caCalls = 0;
  final List<ProxyTunnel> tunnels = [];

  @override
  bool get isConnected => connected;

  @override
  Future<ProxyTunnel> openTunnel() async {
    openCalls++;
    final error = tunnelError;
    if (error != null) throw error;
    if (!connected) {
      throw const ProxyTunnelException('Connect to the desktop first.');
    }
    final tunnel = tunnelFactory?.call() ?? FakeProxyTunnel(echo: true);
    tunnels.add(tunnel);
    return tunnel;
  }

  @override
  Future<String> fetchCaCertificatePem() async {
    caCalls++;
    final error = caError;
    if (error != null) throw error;
    return caPem;
  }
}

class FakeCaptureProxy implements CaptureProxy {
  FakeCaptureProxy({this.port = 50123});

  @override
  final int port;

  @override
  bool isRunning = false;

  @override
  int activeTunnels = 0;

  int startCalls = 0;
  int stopCalls = 0;

  @override
  Future<int> start({int port = 0}) async {
    startCalls++;
    isRunning = true;
    return this.port;
  }

  @override
  Future<void> stop() async {
    stopCalls++;
    isRunning = false;
    activeTunnels = 0;
  }
}

class FakeCapturePlatform implements CapturePlatform {
  FakeCapturePlatform({
    this.isAndroid = true,
    this.supported = true,
    this.manualCaInstall = false,
    this.message,
    this.cachePath = '',
    this.startError,
    this.permissionError,
    this.stopError,
    this.statusError,
    this.cacheError,
    this.installError,
    this.capabilityError,
  });

  @override
  bool isAndroid;
  bool supported;
  bool manualCaInstall;
  String? message;
  String cachePath;

  VpnRuntimeStatus status = VpnRuntimeStatus.disabled;
  CaInstallResult caInstallResult = const CaInstallResult(manual: false);
  Object? capabilityError;
  Object? permissionError;
  Object? startError;
  Object? stopError;
  Object? statusError;
  Object? cacheError;
  Object? installError;
  bool permissionGranted = true;
  int? startedPort;
  String? installedPath;
  int openSettingsCalls = 0;
  Object? openSettingsError;
  void Function(int port)? onStartVpn;
  void Function()? onStopVpn;
  final List<String> calls = [];
  bool caInstalled = false;

  @override
  Future<ConnectionApp?> appForConnection(
    int clientPort,
    int proxyPort,
  ) async => null;

  @override
  Future<bool> isCaInstalled(String pem) async => caInstalled;

  @override
  Future<CaptureCapabilities> capabilities() async {
    calls.add('capabilities');
    final error = capabilityError;
    if (error != null) throw error;
    return CaptureCapabilities(
      android: isAndroid,
      supported: supported,
      manualCaInstall: manualCaInstall,
      message: message,
    );
  }

  @override
  Future<void> ensureVpnPermission() async {
    calls.add('ensureVpnPermission');
    final error = permissionError;
    if (error != null) throw error;
    if (!permissionGranted) {
      throw const CapturePlatformException('VPN permission was not granted.');
    }
  }

  @override
  Future<void> startVpn(int port) async {
    calls.add('startVpn:$port');
    onStartVpn?.call(port);
    final error = startError;
    if (error != null) throw error;
    startedPort = port;
    status = VpnRuntimeStatus(state: VpnRuntimeState.active, port: port);
  }

  @override
  Future<void> stopVpn() async {
    calls.add('stopVpn');
    onStopVpn?.call();
    final error = stopError;
    if (error != null) throw error;
    status = VpnRuntimeStatus.disabled;
  }

  @override
  Future<VpnRuntimeStatus> vpnStatus() async {
    calls.add('vpnStatus');
    final error = statusError;
    if (error != null) throw error;
    return status;
  }

  @override
  Future<String> cacheDirectory() async {
    calls.add('cacheDirectory');
    final error = cacheError;
    if (error != null) throw error;
    return cachePath;
  }

  @override
  Future<CaInstallResult> installCaCertificate(String path) async {
    calls.add('installCaCertificate');
    final error = installError;
    if (error != null) throw error;
    installedPath = path;
    return caInstallResult;
  }

  @override
  Future<void> openCaSettings() async {
    calls.add('openCaSettings');
    openSettingsCalls++;
    final error = openSettingsError;
    if (error != null) throw error;
  }
}

class FakePairingGateway implements PairingGateway {
  FakePairingGateway({this.result, this.error});

  StoredCompanion? result;
  Object? error;
  PairingTarget? claimedTarget;
  String? claimedDeviceName;
  String? claimedDeviceKey;
  bool closed = false;

  @override
  Future<StoredCompanion> claim(
    PairingTarget target, {
    required String deviceName,
    required String deviceKey,
  }) async {
    claimedTarget = target;
    claimedDeviceName = deviceName;
    claimedDeviceKey = deviceKey;
    final failure = error;
    if (failure != null) throw failure;
    return result ?? testCompanion();
  }

  @override
  Future<void> close() async {
    closed = true;
  }
}

PairingTarget testTarget() => PairingTarget.fromFields(
  host: '192.0.2.10',
  port: '8091',
  pairingId: 'pair-1',
  code: '123456',
  fingerprint:
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
);
