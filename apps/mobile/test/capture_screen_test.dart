import 'package:flutter_test/flutter_test.dart';
import 'package:htk_companion/src/capture/capture_platform.dart';
import 'package:htk_companion/src/capture/phone_capture_controller.dart';
import 'package:htk_companion/src/design/widgets.dart';
import 'package:htk_companion/src/screens/capture_screen.dart';
import 'package:htk_companion/src/state/companion_controller.dart';
import 'package:htk_companion/src/storage/companion_store.dart';

import 'support/fakes.dart';
import 'support/pump.dart';

void main() {
  testWidgets('Android capture card shows status, controls and CA steps', (
    tester,
  ) async {
    final capture = PhoneCaptureController(
      source: FakeCaptureTunnelSource(),
      platform: FakeCapturePlatform(),
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
    );
    addTearDown(capture.dispose);
    await capture.initialize();

    await pumpScreen(tester, null, CaptureScreen(capture: capture));

    expect(find.text('Capture phone traffic'), findsOneWidget);
    expect(find.text('OFF'), findsOneWidget);
    expect(find.text('Enable phone capture'), findsOneWidget);
    expect(find.text('Install CA certificate'), findsOneWidget);
    expect(find.text('HOW CAPTURE WORKS'), findsOneWidget);
    expect(find.textContaining('Most apps are not decrypted'), findsOneWidget);
    expect(find.textContaining('HTTPS cannot be read yet'), findsNothing);

    await capture.enable();
    await tester.pump();
    expect(find.text('CAPTURING'), findsOneWidget);
    expect(find.textContaining('HTTPS cannot be read yet'), findsOneWidget);
  });

  testWidgets('iOS shows Android only for now', (tester) async {
    final capture = PhoneCaptureController(
      source: FakeCaptureTunnelSource(),
      platform: FakeCapturePlatform(
        isAndroid: false,
        supported: false,
        message: 'On-device capture is Android only for now.',
      ),
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
    );
    addTearDown(capture.dispose);
    await capture.initialize();

    await pumpScreen(tester, null, CaptureScreen(capture: capture));

    expect(find.text('Android only for now'), findsOneWidget);
    expect(find.text('Enable phone capture'), findsNothing);
    expect(find.textContaining('Remote capture'), findsOneWidget);
  });

  testWidgets('offline desktop disables enabling with an explanation', (
    tester,
  ) async {
    final capture = PhoneCaptureController(
      source: FakeCaptureTunnelSource(connected: false),
      platform: FakeCapturePlatform(),
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
    );
    addTearDown(capture.dispose);
    await capture.initialize();

    await pumpScreen(tester, null, CaptureScreen(capture: capture));

    final button = tester.widget<HtkButton>(
      find.widgetWithText(HtkButton, 'Enable phone capture'),
    );
    expect(button.onPressed, isNull);
    expect(
      find.textContaining('Pair with the desktop and keep its remote access'),
      findsOneWidget,
    );
  });

  testWidgets('enabling updates the card to capturing and shows the proxy', (
    tester,
  ) async {
    final platform = FakeCapturePlatform();
    final capture = PhoneCaptureController(
      source: FakeCaptureTunnelSource(),
      platform: platform,
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
    );
    addTearDown(capture.dispose);
    await capture.initialize();

    await pumpScreen(tester, null, CaptureScreen(capture: capture));
    await tester.tap(find.text('Enable phone capture'));
    await tester.pumpAndSettle();

    expect(capture.phase, CapturePhase.active);
    expect(find.text('CAPTURING'), findsOneWidget);
    expect(find.text('Disable phone capture'), findsOneWidget);
    expect(
      find.text('Running on 127.0.0.1:${platform.startedPort}'),
      findsOneWidget,
    );
    expect(find.text('Active (proxy-only)'), findsOneWidget);
  });

  testWidgets('install CA writes the PEM and reports the installer prompt', (
    tester,
  ) async {
    String? writtenPath;
    String? writtenPem;
    final platform = FakeCapturePlatform(cachePath: '/cache');
    final capture = PhoneCaptureController(
      source: FakeCaptureTunnelSource(),
      platform: platform,
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
      writeCaFile: (path, pem) async {
        writtenPath = path;
        writtenPem = pem;
      },
    );
    addTearDown(capture.dispose);
    await capture.initialize();
    await capture.installCaCertificate();

    await pumpScreen(tester, null, CaptureScreen(capture: capture));

    expect(capture.caState, CaptureCaState.promptOpened);
    expect(writtenPath, '/cache/htk-ca.pem');
    expect(writtenPem, contains('BEGIN CERTIFICATE'));
    expect(platform.installedPath, writtenPath);
    expect(platform.installedPath, isNotNull);
    expect(
      find.textContaining('Android opened the certificate installer'),
      findsOneWidget,
    );
    expect(find.text('Install again'), findsOneWidget);
  });

  testWidgets('manual Android 11+ CA install explains the Settings flow', (
    tester,
  ) async {
    final platform =
        FakeCapturePlatform(cachePath: '/cache', manualCaInstall: true)
          ..caInstallResult = const CaInstallResult(
            manual: true,
            file: 'Download/htk-ca-1a2b3c4d.crt',
          );
    final capture = PhoneCaptureController(
      source: FakeCaptureTunnelSource(),
      platform: platform,
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
      writeCaFile: (path, pem) async {},
    );
    addTearDown(capture.dispose);
    await capture.initialize();
    await capture.installCaCertificate();

    await pumpScreen(tester, null, CaptureScreen(capture: capture));

    expect(capture.caState, CaptureCaState.manualInstall);
    expect(
      find.textContaining('Android 11+ only installs CA certificates'),
      findsOneWidget,
    );
    expect(find.textContaining('Download/htk-ca-1a2b3c4d.crt'), findsOneWidget);
    expect(find.text('Save CA & open Settings again'), findsOneWidget);
    expect(find.text('Android 11+ install steps'), findsOneWidget);
    expect(find.text('Open Settings again'), findsOneWidget);

    await tester.ensureVisible(find.text('Android 11+ install steps'));
    await tester.tap(find.text('Android 11+ install steps'));
    await tester.pumpAndSettle();
    expect(find.text('Install the CA on Android 11+'), findsOneWidget);
    await tester.tap(find.text('Got it'));
    await tester.pumpAndSettle();

    await tester.ensureVisible(find.text('Open Settings again'));
    await tester.tap(find.text('Open Settings again'));
    await tester.pump();
    expect(platform.openSettingsCalls, 1);
  });

  testWidgets('a failed enable shows a clear error', (tester) async {
    final capture = PhoneCaptureController(
      source: FakeCaptureTunnelSource(),
      platform: FakeCapturePlatform(
        startError: const CapturePlatformException('VPN refused'),
      ),
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
    );
    addTearDown(capture.dispose);
    await capture.initialize();

    await pumpScreen(tester, null, CaptureScreen(capture: capture));
    await tester.tap(find.text('Enable phone capture'));
    await tester.pumpAndSettle();

    expect(find.text('ERROR'), findsOneWidget);
    expect(find.textContaining('VPN refused'), findsOneWidget);
  });

  testWidgets('the app shell exposes the Capture tab after pairing', (
    tester,
  ) async {
    final controller = CompanionController(
      store: MemoryCompanionStore(testCompanion()),
      clientFactory: (_) => FakeCompanionClient(),
    );
    addTearDown(controller.dispose);
    await controller.start();
    final capture = PhoneCaptureController(
      source: FakeCaptureTunnelSource(),
      platform: FakeCapturePlatform(),
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
    );
    addTearDown(capture.dispose);
    await capture.initialize();

    await pumpApp(tester, controller, capture: capture);
    await tester.tap(find.text('Capture'));
    await tester.pumpAndSettle();

    expect(find.text('Capture phone traffic'), findsOneWidget);
    expect(find.text('Enable phone capture'), findsOneWidget);
  });
}
