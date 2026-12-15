// End-to-end pairing and remote-capture check against the real daemon.
//
// Run from apps/mobile after building the daemon:
//
//   (cd ../../core && cargo build -p htk-cli --bin htk)
//   HTK_BIN=../../core/target/debug/htk dart run tool/pairing_e2e.dart
//
// The tool starts its own daemon on loopback with remote access enabled, uses
// the companion's real PinnedPairingGateway/GrpcCompanionClient over TLS and
// checks pairing, every remote RPC, pause/resume, revocation and reconnection.
// It never touches ~/.htk and exits non-zero on the first failed expectation.
//
// Optional: --keep leaves the daemon data directory and prints it.

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:grpc/grpc.dart';
import 'package:htk_companion/src/connection/companion_client.dart';
import 'package:htk_companion/src/connection/errors.dart';
import 'package:htk_companion/src/model/models.dart';
import 'package:htk_companion/src/model/stored_companion.dart';
import 'package:htk_companion/src/pairing/fingerprint.dart';
import 'package:htk_companion/src/pairing/pairing_gateway.dart';
import 'package:htk_companion/src/pairing/pairing_link.dart';
import 'package:htk_companion/src/proto/htk.pb.dart' as proto;
import 'package:htk_companion/src/proto/htk.pbgrpc.dart' as rpc;
import 'package:htk_companion/src/storage/companion_store_core.dart';

final List<String> _failures = [];
int _checks = 0;

void main(List<String> args) async {
  final keep = args.contains('--keep');
  Process? daemon;
  Directory? dataDir;
  final logs = StringBuffer();
  try {
    final binary = _resolveBinary();
    _section('daemon');
    _log('binary: $binary');
    dataDir = await Directory.systemTemp.createTemp('htk-pairing-e2e-');
    final ports = await _freePorts(4);
    final controlPort = ports[0];
    final remotePort = ports[1];
    final proxyPort = ports[2];
    final originPort = ports[3];
    final origin = await _startOrigin(originPort);

    daemon = await Process.start(
      binary,
      [
        'daemon',
        '--grpc',
        '127.0.0.1:$controlPort',
        '--socket',
        '${dataDir.path}/htk.sock',
        '--proxy',
        '127.0.0.1:$proxyPort',
        '--h3-listen',
        'off',
        '--ca-dir',
        '${dataDir.path}/ca',
        '--capture',
        '${dataDir.path}/capture.jsonl',
        '--store-dir',
        '${dataDir.path}/store',
        '--token-file',
        '${dataDir.path}/daemon-token',
        '--config',
        '${dataDir.path}/config.json',
        '--rules',
        '${dataDir.path}/rules.json',
        '--remote',
        'on',
        '--remote-listen',
        '127.0.0.1:$remotePort',
        '--remote-host',
        '127.0.0.1',
      ],
      environment: {'HTK_E2E': '1'},
    );
    daemon.stdout.transform(utf8.decoder).listen(logs.write);
    daemon.stderr.transform(utf8.decoder).listen(logs.write);

    final tokenFile = File('${dataDir.path}/daemon-token');
    await _waitFor(
      () async =>
          tokenFile.existsSync() && await _canConnect('127.0.0.1', controlPort),
      'daemon control plane',
    );
    final token = (await tokenFile.readAsString()).trim();
    _check(token.isNotEmpty, 'daemon token file is non-empty');

    final channel = ClientChannel(
      '127.0.0.1',
      port: controlPort,
      options: ChannelOptions(credentials: ChannelCredentials.insecure()),
    );
    final control = rpc.CaptureServiceClient(channel);
    final pairingAdmin = rpc.PairingServiceClient(channel);
    final local = _LocalControl(control, pairingAdmin, token);

    final remote = await _retry(
      () => local.remoteStatus(),
      'remote listener status',
    );
    _check(remote.enabled, 'remote listener started (${remote.error})');
    _check(remote.error.isEmpty, 'remote listener reports no error');

    // ---------------------------------------------------------------- offer
    _section('pairing offer');
    final offer = await local.beginPairing('iPhone E2E', 'ios');
    _check(
      offer.host == '127.0.0.1',
      'offer advertises 127.0.0.1 (${offer.host})',
    );
    _check(offer.port == remotePort, 'offer advertises the listener port');
    _check(
      offer.hostCertificateFingerprint.length == 32,
      'offer carries a SHA-256 leaf fingerprint',
    );
    final offerFingerprint = Fingerprint.hex(offer.hostCertificateFingerprint);
    _check(
      offerFingerprint == Fingerprint.ofBytes(offer.hostCertificate),
      'fingerprint is the SHA-256 of the leaf DER certificate',
    );
    final caDer = Fingerprint.pemToDer(
      await File('${dataDir.path}/remote/ca.pem').readAsString(),
    );
    _check(
      offerFingerprint != Fingerprint.ofBytes(caDer),
      'pin is the leaf certificate, not the CA',
    );
    final remoteStatusPem = utf8.decode(remote.certificate);
    _check(
      Fingerprint.matchesPem(remoteStatusPem, offerFingerprint),
      'RemoteStatus certificate matches the offer fingerprint',
    );
    _check(
      await _canConnect(offer.host, offer.port),
      'advertised host/port accepts connections',
    );
    _check(
      offer.expiresAtUnixMs.toInt() > DateTime.now().millisecondsSinceEpoch,
      'offer has not expired',
    );

    // ------------------------------------------------------ rejected claims
    _section('rejected claims');
    final beforeClaims = await local.listDevices();
    final wrongPin = _target(offer, fingerprint: '11' * 32);
    final wrongPinGateway = PinnedPairingGateway(wrongPin);
    try {
      await wrongPinGateway.claim(
        wrongPin,
        deviceName: 'iPhone E2E',
        deviceKey: 'e2e-key',
      );
      _check(false, 'wrong fingerprint is rejected');
    } on CompanionException catch (error) {
      _check(
        error.failure == CompanionFailure.pinMismatch,
        'wrong fingerprint fails as pinMismatch (${error.failure.name})',
      );
    } finally {
      await wrongPinGateway.close();
    }
    _check(
      (await local.listDevices()).length == beforeClaims.length,
      'wrong fingerprint does not pair a device',
    );

    final wrongCodeOffer = await local.beginPairing('Wrong code', 'ios');
    final wrongCode = _target(
      wrongCodeOffer,
      code: _differentCode(wrongCodeOffer.code),
    );
    final wrongCodeGateway = PinnedPairingGateway(wrongCode);
    try {
      await wrongCodeGateway.claim(
        wrongCode,
        deviceName: 'Wrong code',
        deviceKey: 'e2e-key',
      );
      _check(false, 'wrong code is rejected');
    } on CompanionException catch (error) {
      _check(
        error.failure == CompanionFailure.rejected,
        'wrong code reads as a rejected pairing (${error.failure.name})',
      );
      _check(
        error.message.toLowerCase().contains('code'),
        'wrong-code message explains the code (${error.message})',
      );
    } finally {
      await wrongCodeGateway.close();
    }

    // ---------------------------------------------------------- real claim
    _section('claim');
    final target = _target(offer);
    _check(
      target.authority == '127.0.0.1:$remotePort',
      'PairingTarget authority matches the offer',
    );
    final gateway = PinnedPairingGateway(target);
    final StoredCompanion claimed;
    try {
      claimed = await gateway.claim(
        target,
        deviceName: 'iPhone E2E',
        deviceKey: generateDeviceKey(),
      );
    } finally {
      await gateway.close();
    }
    _check(claimed.host == '127.0.0.1', 'claimed host is reachable');
    _check(claimed.port == remotePort, 'claimed port matches');
    _check(claimed.token.isNotEmpty, 'claim returns an access token');
    _check(claimed.deviceId.startsWith('dev_'), 'claim returns a device id');
    _check(
      Fingerprint.matchesPem(claimed.certificatePem, offerFingerprint),
      'stored certificate is the pinned leaf PEM',
    );
    _check(
      Fingerprint.matchesPem(claimed.certificatePem, claimed.fingerprint),
      'stored fingerprint matches the stored certificate',
    );
    _log('device ${claimed.deviceId}, token length ${claimed.token.length}');

    final devices = await local.listDevices();
    _check(devices.length == beforeClaims.length + 1, 'device was recorded');
    _check(
      devices.any(
        (device) =>
            device.id == claimed.deviceId &&
            device.name == 'iPhone E2E' &&
            device.kind == 'ios',
      ),
      'device list shows the claimed phone',
    );
    final deviceFile = await File('${dataDir.path}/devices.json')
        .readAsString();
    _check(
      !deviceFile.contains(claimed.token),
      'plaintext token is not in devices.json',
    );
    _check(deviceFile.contains('token_sha256'), 'only the token hash persists');

    final replayOffer = PairingTarget(
      host: target.host,
      port: target.port,
      pairingId: target.pairingId,
      code: target.code,
      fingerprint: target.fingerprint,
    );
    final replayGateway = PinnedPairingGateway(replayOffer);
    try {
      await replayGateway.claim(
        replayOffer,
        deviceName: 'Replay',
        deviceKey: 'e2e-key',
      );
      _check(false, 'a used pairing cannot be claimed twice');
    } on CompanionException catch (error) {
      _check(
        error.failure == CompanionFailure.rejected,
        'replay is rejected (${error.failure.name})',
      );
    } finally {
      await replayGateway.close();
    }

    // --------------------------------------------------------------- store
    _section('storage');
    final store = MemoryCompanionStore();
    await store.save(claimed);
    final loaded = await store.load();
    _check(loaded != null, 'CompanionStore round-trips the credential');
    _check(loaded?.token == claimed.token, 'token survives the store');
    _check(
      loaded?.certificatePem == claimed.certificatePem,
      'certificate survives the store',
    );
    _check(
      loaded?.fingerprint == claimed.fingerprint,
      'pin survives the store',
    );
    _check(
      loaded?.deviceId == claimed.deviceId,
      'device id survives the store',
    );

    // --------------------------------------------------------------- RPCs
    _section('remote RPCs');
    var client = GrpcCompanionClient(loaded!);
    try {
      final session = await local.startSession('e2e');
      final list = await client.listSessions(limit: 10);
      _check(
        list.any((row) => row.id == session.id),
        'ListSessions includes the active session',
      );

      final events = client.events(sessionId: session.id);
      final firstEvent = Completer<proto.CaptureEvent>();
      final streamSubscription = events.listen(
        (event) {
          if (!firstEvent.isCompleted) firstEvent.complete(event);
        },
        onError: (Object error, StackTrace stack) {
          if (!firstEvent.isCompleted) firstEvent.completeError(error, stack);
        },
      );
      await _sendThroughProxy(proxyPort, originPort, '/e2e/hello');
      final event = await firstEvent.future.timeout(
        const Duration(seconds: 10),
      );
      _check(
        event.sessionId == session.id,
        'StreamEvents delivers the session',
      );
      await streamSubscription.cancel();

      final page = await _waitForExchange(client, session.id);
      _check(
        page.exchanges.isNotEmpty,
        'GetSessionExchanges returns exchanges',
      );
      final exchange = page.exchanges.first;
      _check(exchange.status == 200, 'proxied exchange completed with 200');
      _check(
        exchange.responseBodyBytes > 0,
        'exchange records a response body',
      );
      final blobId = exchange.responseBody?.blobId ?? '';
      _check(blobId.isNotEmpty, 'exchange references a response blob');
      final blob = await client.getBlobRange(
        blobId,
        offset: 0,
        length: exchange.responseBodyBytes,
      );
      _check(
        utf8.decode(blob).contains('e2e-ok'),
        'GetBlobRange returns the captured body',
      );
      _check(page.total >= 1, 'exchange total is reported');

      await client.pauseSession(session.id);
      final paused = await _waitForSessionState(
        client,
        session.id,
        SessionPhase.paused,
      );
      _check(paused.isPaused, 'PauseSession pauses the session');
      await client.resumeSession(session.id);
      final resumed = await _waitForSessionState(
        client,
        session.id,
        SessionPhase.recording,
      );
      _check(resumed.isRecording, 'ResumeSession resumes the session');

      final denied = await _expectRejected(
        () => client.getBlobRange('blob-does-not-exist', length: 1),
      );
      _check(denied, 'invalid arguments surface as a rejected RPC');

      // ---------------------------------------------------- stream drop
      _section('reconnect after stream drop');
      final secondStream = client.events(sessionId: session.id);
      final drop = Completer<void>();
      final secondSub = secondStream.listen(
        (_) {},
        onError: (Object _) {
          if (!drop.isCompleted) drop.complete();
        },
        onDone: () {
          if (!drop.isCompleted) drop.complete();
        },
      );
      // Stop the remote listener: every live stream ends and new ones fail.
      _log('stopping the remote listener');
      await local.setRemoteAccess(false);
      _log('listener stopped; waiting for the live stream to end');
      await drop.future.timeout(const Duration(seconds: 10));
      await secondSub.cancel();
      _check(true, 'live stream ended when the listener stopped');

      _log('restarting the remote listener');
      await local.setRemoteAccess(true, listen: '127.0.0.1:$remotePort');
      final restarted = await _retry(
        () => local.remoteStatus(),
        'restarted remote listener',
      );
      _check(restarted.enabled, 'remote listener restarts on the same port');

      await client.close();
      client = GrpcCompanionClient(loaded);
      final afterDrop = await _retry(
        () => client.listSessions(limit: 10),
        'reconnect with the stored token',
      );
      _check(
        afterDrop.any((row) => row.id == session.id),
        'stored token still authenticates after a drop',
      );
      final thirdStream = client.events(sessionId: session.id);
      final thirdEvent = Completer<proto.CaptureEvent>();
      final thirdSub = thirdStream.listen(
        (event) {
          if (!thirdEvent.isCompleted) thirdEvent.complete(event);
        },
        onError: (Object error, StackTrace stack) {
          if (!thirdEvent.isCompleted) thirdEvent.completeError(error, stack);
        },
      );
      await _sendThroughProxy(proxyPort, originPort, '/e2e/after-drop');
      await thirdEvent.future.timeout(const Duration(seconds: 10));
      await thirdSub.cancel();
      _check(true, 'streaming resumes after reconnect');

      // ------------------------------------------------------------- revoke
      _section('revoke');
      await local.revokeDevice(claimed.deviceId);
      _check(
        (await local.listDevices()).every(
          (device) => device.id != claimed.deviceId,
        ),
        'revoked device disappears from the desktop list',
      );
      final revoked = await _expectUnauthorized(
        () => client.listSessions(limit: 5),
      );
      _check(revoked, 'revoked token is UNAUTHENTICATED');
      final revokedStream = await _expectUnauthorized(
        () => client
            .events(sessionId: session.id)
            .first
            .timeout(const Duration(seconds: 10)),
      );
      _check(revokedStream, 'revoked token cannot open StreamEvents');
      await client.close();
      await _waitFor(
        () async => (await local.remoteStatus()).pairedDevices == 0,
        'device count refresh',
      );

      await local.stopSession(session.id);
    } finally {
      await client.close();
      await channel.shutdown();
      await origin.close(force: true);
    }
  } on Object catch (error, stack) {
    _failures.add('uncaught: $error\n$stack');
  } finally {
    daemon?.kill(ProcessSignal.sigterm);
    try {
      await daemon?.exitCode.timeout(const Duration(seconds: 5));
    } on TimeoutException {
      daemon?.kill(ProcessSignal.sigkill);
    }
    if (_failures.isNotEmpty) {
      _log('\n--- daemon log ---\n$logs');
    }
    if (dataDir != null) {
      if (keep) {
        _log('data kept at ${dataDir.path}');
      } else {
        await dataDir.delete(recursive: true);
      }
    }
  }

  _section('result');
  if (_failures.isEmpty) {
    stdout.writeln('PASS: $_checks checks');
    exit(0);
  }
  for (final failure in _failures) {
    stdout.writeln('FAIL: $failure');
  }
  stdout.writeln('$_failures of $_checks checks failed');
  exit(1);
}

// ---------------------------------------------------------------------------
// Helpers

class _LocalControl {
  _LocalControl(this.capture, this.pairing, this.token);

  final rpc.CaptureServiceClient capture;
  final rpc.PairingServiceClient pairing;
  final String token;

  CallOptions get _options => CallOptions(
    metadata: {'authorization': 'Bearer $token'},
    timeout: const Duration(seconds: 15),
  );

  Future<proto.RemoteStatus> remoteStatus() =>
      pairing.getRemoteStatus(proto.Empty(), options: _options);

  Future<proto.PairingOffer> beginPairing(String name, String kind) =>
      pairing.beginPairing(
        proto.BeginPairingRequest(deviceName: name, deviceKind: kind),
        options: _options,
      );

  Future<List<proto.PairedDevice>> listDevices() async {
    final response = await pairing.listDevices(
      proto.Empty(),
      options: _options,
    );
    return response.devices;
  }

  Future<void> revokeDevice(String deviceId) => pairing.revokeDevice(
    proto.RevokeDeviceRequest(deviceId: deviceId),
    options: _options,
  );

  Future<proto.RemoteStatus> setRemoteAccess(
    bool enabled, {
    String listen = '',
  }) => pairing.setRemoteAccess(
    proto.RemoteAccessRequest(enabled: enabled, listen: listen),
    options: _options,
  );

  Future<proto.Session> startSession(String name) => capture.startSession(
    proto.StartSessionRequest(name: name),
    options: _options,
  );

  Future<proto.Session> stopSession(String id) => capture.stopSession(
    proto.StopSessionRequest(sessionId: id),
    options: _options,
  );
}

PairingTarget _target(
  proto.PairingOffer offer, {
  String? fingerprint,
  String? code,
}) {
  return PairingTarget(
    host: offer.host,
    port: offer.port,
    pairingId: offer.pairingId,
    code: code ?? offer.code,
    fingerprint:
        fingerprint ?? Fingerprint.hex(offer.hostCertificateFingerprint),
  );
}

String _differentCode(String code) {
  if (code.isEmpty || code == '000000') return '111111';
  final last = code.endsWith('0') ? '1' : '0';
  return code.replaceRange(code.length - 1, code.length, last);
}

Future<HttpServer> _startOrigin(int port) async {
  final origin = await HttpServer.bind(InternetAddress.loopbackIPv4, port);
  origin.listen((request) async {
    request.response.headers.contentType = ContentType.json;
    request.response.write('{"status":"e2e-ok","path":"${request.uri.path}"}');
    await request.response.close();
  });
  return origin;
}

Future<void> _sendThroughProxy(
  int proxyPort,
  int originPort,
  String path,
) async {
  final http = HttpClient();
  http.findProxy = (_) => 'PROXY 127.0.0.1:$proxyPort';
  try {
    final request = await http.getUrl(
      Uri.parse('http://127.0.0.1:$originPort$path'),
    );
    final response = await request.close().timeout(const Duration(seconds: 10));
    await response.drain<void>();
    if (response.statusCode != 200) {
      throw StateError('proxy returned ${response.statusCode}');
    }
  } finally {
    http.close(force: true);
  }
}

Future<ExchangePage> _waitForExchange(
  CompanionClient client,
  String sessionId,
) async {
  ExchangePage page = const ExchangePage(exchanges: [], total: 0);
  await _waitFor(() async {
    page = await client.sessionExchanges(sessionId, limit: 50);
    return page.exchanges.any(
      (exchange) => exchange.completed && exchange.status == 200,
    );
  }, 'captured exchange');
  return page;
}

Future<SessionInfo> _waitForSessionState(
  CompanionClient client,
  String sessionId,
  SessionPhase phase,
) async {
  SessionInfo? found;
  await _waitFor(() async {
    final sessions = await client.listSessions(limit: 10);
    for (final session in sessions) {
      if (session.id == sessionId) found = session;
    }
    return found?.phase == phase;
  }, 'session state ${phase.name}');
  return found!;
}

Future<bool> _expectRejected(Future<Object?> Function() call) async {
  try {
    await call();
    return false;
  } on CompanionException catch (error) {
    return error.failure == CompanionFailure.rejected;
  }
}

Future<bool> _expectUnauthorized(Future<Object?> Function() call) async {
  try {
    await call();
    return false;
  } on CompanionException catch (error) {
    return error.failure == CompanionFailure.unauthorized;
  }
}

Future<T> _retry<T>(
  Future<T> Function() call,
  String what, {
  Duration timeout = const Duration(seconds: 15),
}) async {
  final deadline = DateTime.now().add(timeout);
  Object? last;
  while (DateTime.now().isBefore(deadline)) {
    try {
      return await call();
    } on Object catch (error) {
      last = error;
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }
  throw StateError('timed out waiting for $what: $last');
}

Future<void> _waitFor(
  Future<bool> Function() probe,
  String what, {
  Duration timeout = const Duration(seconds: 15),
}) async {
  final deadline = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(deadline)) {
    if (await probe()) return;
    await Future<void>.delayed(const Duration(milliseconds: 50));
  }
  throw StateError('timed out waiting for $what');
}

Future<bool> _canConnect(String host, int port) async {
  try {
    final socket = await Socket.connect(
      host,
      port,
      timeout: const Duration(milliseconds: 300),
    );
    socket.destroy();
    return true;
  } on Object {
    return false;
  }
}

Future<List<int>> _freePorts(int count) async {
  final servers = <ServerSocket>[];
  try {
    for (var index = 0; index < count; index++) {
      servers.add(await ServerSocket.bind(InternetAddress.loopbackIPv4, 0));
    }
    return [for (final server in servers) server.port];
  } finally {
    for (final server in servers) {
      await server.close();
    }
  }
}

String _resolveBinary() {
  final configured = Platform.environment['HTK_BIN'];
  if (configured != null && configured.isNotEmpty) {
    if (!File(configured).existsSync()) {
      stderr.writeln('HTK_BIN points at a missing file: $configured');
      exit(2);
    }
    return configured;
  }
  final candidates = [
    '${Directory.current.path}/../../core/target/debug/htk',
    '${Directory.current.path}/core/target/debug/htk',
    '${Directory.current.path}/../core/target/debug/htk',
  ];
  for (final candidate in candidates) {
    if (File(candidate).existsSync()) return candidate;
  }
  stderr.writeln(
    'htk binary not found. Build it and set HTK_BIN, e.g.\n'
    '  (cd core && cargo build -p htk-cli --bin htk)\n'
    '  HTK_BIN=core/target/debug/htk dart run tool/pairing_e2e.dart',
  );
  exit(2);
}

void _section(String name) => stdout.writeln('\n== $name ==');
void _log(String message) => stdout.writeln('  $message');

void _check(bool condition, String description) {
  _checks++;
  if (condition) {
    _log('ok   $description');
  } else {
    _log('FAIL $description');
    _failures.add(description);
  }
}
