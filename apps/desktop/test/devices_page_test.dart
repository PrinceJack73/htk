import 'package:fixnum/fixnum.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/devices_page.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/daemon/pairing_link.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';
import 'package:qr_flutter/qr_flutter.dart';

final _fingerprintBytes = List<int>.generate(32, (index) => index);
final _fingerprintHex = PairingLink.fingerprintHex(_fingerprintBytes);

/// Mutable clock so countdown tests can advance time deliberately (widget
/// tests fake timers, not `DateTime.now`).
class _Clock {
  _Clock(this.value);

  DateTime value;

  DateTime call() => value;
}

/// Pairing-only client. Everything else on the CaptureClient surface is a test
/// bug and throws through the default noSuchMethod.
class _DeviceClient implements CaptureClient {
  _DeviceClient({RemoteStatus? status, List<PairedDevice> devices = const []})
    : remoteStatus =
          status ??
          RemoteStatus(
            enabled: false,
            listen: defaultRemoteListen,
            certificateFingerprint: _fingerprintBytes,
          ),
      devices = List.of(devices);

  RemoteStatus remoteStatus;
  List<PairedDevice> devices;
  PairingOffer? offer;
  Object? statusError;
  Object? devicesError;
  Object? beginError;
  Object? saveError;
  Object? revokeError;

  int beginCalls = 0;
  bool? lastEnabled;
  String? lastListen;
  final List<String> revoked = [];

  @override
  Future<PairingOffer> beginPairing({
    String deviceName = '',
    String deviceKind = '',
  }) async {
    beginCalls++;
    final error = beginError;
    if (error != null) throw error;
    return offer ??
        PairingOffer(
          pairingId: 'pair_1',
          code: '482913',
          host: '192.168.1.24',
          port: 8091,
          expiresAtUnixMs: Int64(4102444800000),
          hostCertificateFingerprint: _fingerprintBytes,
        );
  }

  @override
  Future<List<PairedDevice>> listDevices() async {
    final error = devicesError;
    if (error != null) throw error;
    return List.of(devices);
  }

  @override
  Future<void> revokeDevice(String deviceId) async {
    final error = revokeError;
    if (error != null) throw error;
    revoked.add(deviceId);
    devices = [
      for (final device in devices)
        if (device.id != deviceId) device,
    ];
  }

  @override
  Future<RemoteStatus> getRemoteStatus() async {
    final error = statusError;
    if (error != null) throw error;
    return remoteStatus;
  }

  @override
  Future<RemoteStatus> setRemoteAccess({
    required bool enabled,
    String listen = defaultRemoteListen,
  }) async {
    lastEnabled = enabled;
    lastListen = listen;
    final error = saveError;
    if (error != null) throw error;
    remoteStatus = RemoteStatus(
      enabled: enabled,
      listen: listen,
      certificateFingerprint: _fingerprintBytes,
      pairedDevices: devices.length,
    );
    return remoteStatus;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

PairedDevice _device(
  String id,
  String name, {
  String kind = 'ios',
  int createdOffsetMinutes = 30,
  int lastSeenOffsetMinutes = 2,
}) {
  final now = DateTime.fromMillisecondsSinceEpoch(1764000000000);
  return PairedDevice(
    id: id,
    name: name,
    kind: kind,
    createdAtUnixMs: Int64(
      now
          .subtract(Duration(minutes: createdOffsetMinutes))
          .millisecondsSinceEpoch,
    ),
    lastSeenUnixMs: Int64(
      now
          .subtract(Duration(minutes: lastSeenOffsetMinutes))
          .millisecondsSinceEpoch,
    ),
  );
}

Future<void> _pump(
  WidgetTester tester,
  _DeviceClient client, {
  bool connected = true,
  Size size = const Size(960, 600),
  _Clock? clock,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    MediaQuery(
      data: MediaQueryData(size: size, devicePixelRatio: 1),
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: HtkThemeScope(
          brightness: Brightness.dark,
          child: Align(
            alignment: Alignment.topLeft,
            child: SizedBox(
              width: size.width,
              height: size.height,
              child: DevicesPage(
                client: client,
                connected: connected,
                now: clock?.call,
              ),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

/// The countdown timer never settles, so offer screens pump bounded frames.
Future<void> _pumpFrames(WidgetTester tester, [int frames = 3]) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 20));
  }
}

Future<void> _tapVisible(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
}

void main() {
  testWidgets('remote access toggle saves the listen address', (tester) async {
    final client = _DeviceClient(
      status: RemoteStatus(
        enabled: false,
        listen: '0.0.0.0:8091',
        certificateFingerprint: _fingerprintBytes,
      ),
    );
    await _pump(tester, client);

    expect(find.textContaining('Off — phones cannot connect'), findsOneWidget);
    expect(find.text('0 paired devices'), findsOneWidget);
    expect(find.byKey(const ValueKey('remote-fingerprint')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('remote-toggle')));
    await tester.enterText(
      find.byKey(const ValueKey('remote-listen')),
      '127.0.0.1:9000',
    );
    await tester.tap(find.byKey(const ValueKey('remote-save')));
    await tester.pumpAndSettle();

    expect(client.lastEnabled, isTrue);
    expect(client.lastListen, '127.0.0.1:9000');
    expect(find.textContaining('Listening on 127.0.0.1:9000'), findsOneWidget);
    expect(find.byKey(const ValueKey('remote-notice')), findsOneWidget);
  });

  testWidgets('invalid listen address is rejected before an RPC', (
    tester,
  ) async {
    final client = _DeviceClient();
    await _pump(tester, client);

    await tester.enterText(
      find.byKey(const ValueKey('remote-listen')),
      'localhost',
    );
    await tester.tap(find.byKey(const ValueKey('remote-save')));
    await tester.pumpAndSettle();

    expect(client.lastEnabled, isNull);
    expect(find.textContaining('Use host:port'), findsOneWidget);
  });

  testWidgets('pairing offer shows code, endpoint, link, fingerprint and QR', (
    tester,
  ) async {
    final clock = _Clock(DateTime.fromMillisecondsSinceEpoch(1764000000000));
    final client = _DeviceClient(
      status: RemoteStatus(
        enabled: true,
        listen: '0.0.0.0:8091',
        certificateFingerprint: _fingerprintBytes,
      ),
    );
    client.offer = PairingOffer(
      pairingId: 'pair_abc',
      code: '482913',
      host: '192.168.1.24',
      port: 8091,
      expiresAtUnixMs: Int64(
        clock.value.add(const Duration(minutes: 5)).millisecondsSinceEpoch,
      ),
      hostCertificateFingerprint: _fingerprintBytes,
    );

    await _pump(tester, client, clock: clock);
    await tester.tap(find.byKey(const ValueKey('pair-start')));
    await _pumpFrames(tester);

    expect(client.beginCalls, 1);
    expect(find.byKey(const ValueKey('pairing-offer')), findsOneWidget);
    expect(find.byKey(const ValueKey('pairing-qr')), findsOneWidget);
    expect(find.byType(QrImageView), findsOneWidget);
    expect(
      tester.widget<Text>(find.byKey(const ValueKey('pairing-code'))).data,
      '482913',
    );
    expect(find.text('192.168.1.24:8091'), findsOneWidget);
    expect(find.byKey(const ValueKey('pairing-fingerprint')), findsOneWidget);
    expect(find.textContaining('Expires in 5:00'), findsOneWidget);

    final linkText = tester
        .widget<Text>(find.byKey(const ValueKey('pairing-link')))
        .data!;
    final link = PairingLink.tryParse(linkText);
    expect(link, isNotNull);
    expect(link!.host, '192.168.1.24');
    expect(link.port, 8091);
    expect(link.pairingId, 'pair_abc');
    expect(link.code, '482913');
    expect(link.fingerprint, _fingerprintHex);
  });

  testWidgets('expired code is called out and can be refreshed', (
    tester,
  ) async {
    final clock = _Clock(DateTime.fromMillisecondsSinceEpoch(1764000000000));
    final client = _DeviceClient(
      status: RemoteStatus(enabled: true, listen: '0.0.0.0:8091'),
    );
    client.offer = PairingOffer(
      pairingId: 'pair_abc',
      code: '111222',
      host: '10.0.0.5',
      port: 8091,
      expiresAtUnixMs: Int64(
        clock.value.add(const Duration(seconds: 2)).millisecondsSinceEpoch,
      ),
      hostCertificateFingerprint: _fingerprintBytes,
    );

    await _pump(tester, client, clock: clock);
    await tester.tap(find.byKey(const ValueKey('pair-start')));
    await _pumpFrames(tester);
    expect(find.textContaining('Expires in 0:02'), findsOneWidget);

    clock.value = clock.value.add(const Duration(seconds: 3));
    await tester.pump(const Duration(seconds: 1));
    expect(find.textContaining('Expired'), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey('pair-refresh')));
    await _pumpFrames(tester);
    expect(client.beginCalls, 2);
  });

  testWidgets('cancel hides the offer', (tester) async {
    final client = _DeviceClient(
      status: RemoteStatus(enabled: true, listen: '0.0.0.0:8091'),
    );
    await _pump(tester, client);
    await tester.tap(find.byKey(const ValueKey('pair-start')));
    await _pumpFrames(tester);
    expect(find.byKey(const ValueKey('pairing-offer')), findsOneWidget);

    await _tapVisible(tester, find.byKey(const ValueKey('pair-cancel')));
    await _pumpFrames(tester);
    expect(find.byKey(const ValueKey('pairing-offer')), findsNothing);
    expect(find.byKey(const ValueKey('pair-start')), findsOneWidget);
  });

  testWidgets('pairing with remote access off explains what to do', (
    tester,
  ) async {
    final client = _DeviceClient();
    await _pump(tester, client);

    expect(find.textContaining('Remote access is off'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('pair-start')));
    await _pumpFrames(tester);

    expect(client.beginCalls, 0);
    expect(find.byKey(const ValueKey('pair-error')), findsOneWidget);
    expect(find.textContaining('Turn it on and save'), findsOneWidget);
  });

  testWidgets('paired devices list revokes only after confirmation', (
    tester,
  ) async {
    final clock = _Clock(DateTime.fromMillisecondsSinceEpoch(1764000000000));
    final client = _DeviceClient(
      status: RemoteStatus(
        enabled: true,
        listen: '0.0.0.0:8091',
        certificateFingerprint: _fingerprintBytes,
        pairedDevices: 2,
      ),
      devices: [
        _device('dev_a', 'Phone A'),
        _device('dev_b', 'Tablet B', kind: 'android'),
      ],
    );
    await _pump(tester, client, clock: clock);

    expect(find.byKey(const ValueKey('devices-list')), findsOneWidget);
    expect(find.text('Phone A'), findsOneWidget);
    expect(find.text('Tablet B'), findsOneWidget);
    expect(find.text('IOS'), findsOneWidget);
    expect(find.text('ANDROID'), findsOneWidget);
    expect(find.textContaining('Paired 30m ago'), findsWidgets);
    expect(find.textContaining('last seen 2m ago'), findsWidgets);
    expect(find.text('2 paired devices'), findsOneWidget);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey('device-revoke-dev_a')),
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('device-revoke-confirm')), findsOneWidget);
    expect(client.revoked, isEmpty);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey('device-revoke-cancel')),
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('device-revoke-confirm')), findsNothing);
    expect(client.revoked, isEmpty);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey('device-revoke-dev_a')),
    );
    await tester.pump();
    await _tapVisible(
      tester,
      find.byKey(const ValueKey('device-revoke-confirm-button')),
    );
    await tester.pumpAndSettle();

    expect(client.revoked, ['dev_a']);
    expect(find.text('Phone A'), findsNothing);
    expect(find.text('Tablet B'), findsOneWidget);
    expect(find.textContaining('Revoked Phone A'), findsOneWidget);
  });

  testWidgets('empty device list is explicit', (tester) async {
    final client = _DeviceClient(
      status: RemoteStatus(enabled: true, listen: '0.0.0.0:8091'),
    );
    await _pump(tester, client);

    expect(find.byKey(const ValueKey('devices-empty')), findsOneWidget);
    expect(find.text('No paired devices'), findsOneWidget);
  });

  testWidgets('offline daemon disables everything and says why', (
    tester,
  ) async {
    final client = _DeviceClient();
    await _pump(tester, client, connected: false);

    expect(find.byKey(const ValueKey('devices-offline')), findsOneWidget);
    expect(find.textContaining('Daemon offline'), findsOneWidget);
    expect(find.text('Offline'), findsOneWidget);
    expect(client.beginCalls, 0);
    expect(client.lastEnabled, isNull);
  });

  testWidgets('status load failure is reported and retryable', (tester) async {
    final client = _DeviceClient();
    client.statusError = StateError('listener down');
    await _pump(tester, client);

    expect(find.byKey(const ValueKey('devices-load-error')), findsOneWidget);
    expect(find.textContaining('Could not load devices'), findsOneWidget);

    client.statusError = null;
    await tester.tap(find.byKey(const ValueKey('devices-retry')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('devices-load-error')), findsNothing);
    expect(find.textContaining('Off — phones cannot connect'), findsOneWidget);
  });

  testWidgets('pairing start failure is shown inline', (tester) async {
    final client = _DeviceClient(
      status: RemoteStatus(enabled: true, listen: '0.0.0.0:8091'),
    );
    client.beginError = StateError('listener refused');
    await _pump(tester, client);

    await tester.tap(find.byKey(const ValueKey('pair-start')));
    await _pumpFrames(tester);

    expect(find.textContaining('Could not start pairing'), findsOneWidget);
    expect(find.byKey(const ValueKey('pairing-offer')), findsNothing);
  });

  testWidgets('revoke failure keeps the device and reports the error', (
    tester,
  ) async {
    final client = _DeviceClient(
      status: RemoteStatus(enabled: true, listen: '0.0.0.0:8091'),
      devices: [_device('dev_a', 'Phone A')],
    );
    client.revokeError = StateError('store is read-only');
    await _pump(tester, client);

    await _tapVisible(
      tester,
      find.byKey(const ValueKey('device-revoke-dev_a')),
    );
    await tester.pump();
    await _tapVisible(
      tester,
      find.byKey(const ValueKey('device-revoke-confirm-button')),
    );
    await tester.pumpAndSettle();

    expect(find.text('Phone A'), findsOneWidget);
    expect(find.byKey(const ValueKey('device-error')), findsOneWidget);
    expect(find.textContaining('Could not revoke Phone A'), findsOneWidget);
  });

  testWidgets('960x600 with an offer and devices does not overflow', (
    tester,
  ) async {
    final client = _DeviceClient(
      status: RemoteStatus(
        enabled: true,
        listen: '0.0.0.0:8091',
        certificateFingerprint: _fingerprintBytes,
        pairedDevices: 1,
      ),
      devices: [_device('dev_a', 'Phone A with a fairly long name')],
    );
    await _pump(tester, client, size: const Size(960, 600));
    await tester.tap(find.byKey(const ValueKey('pair-start')));
    await _pumpFrames(tester);

    expect(tester.takeException(), isNull);
    expect(find.byKey(const ValueKey('pairing-qr')), findsOneWidget);
    expect(find.byKey(const ValueKey('devices-list')), findsOneWidget);

    // The long device name is ellipsized, not allowed to overflow.
    await tester.drag(
      find.byType(SingleChildScrollView),
      const Offset(0, -400),
    );
    await tester.pump();
    expect(tester.takeException(), isNull);
  });
}
