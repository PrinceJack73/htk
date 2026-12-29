import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_companion/src/capture/capture_platform.dart';
import 'package:htk_companion/src/capture/phone_capture_controller.dart';
import 'package:htk_companion/src/connection/errors.dart';

import 'support/fakes.dart';

Future<void> settle([int rounds = 8]) async {
  for (var i = 0; i < rounds; i++) {
    await Future<void>.delayed(Duration.zero);
  }
}

void main() {
  group('PhoneCaptureController support and gating', () {
    test('probes Android support and becomes idle', () async {
      final controller = PhoneCaptureController(
        source: FakeCaptureTunnelSource(),
        platform: FakeCapturePlatform(),
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);

      await controller.initialize();

      expect(controller.phase, CapturePhase.idle);
      expect(controller.isSupported, isTrue);
      expect(controller.desktopConnected, isTrue);
    });

    test('reports Android-only on iOS', () async {
      final controller = PhoneCaptureController(
        source: FakeCaptureTunnelSource(),
        platform: FakeCapturePlatform(
          isAndroid: false,
          supported: false,
          message: 'On-device capture is Android only for now.',
        ),
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);

      await controller.initialize();

      expect(controller.phase, CapturePhase.unsupported);
      expect(controller.isAndroid, isFalse);
      expect(controller.notice, contains('Android only'));
    });

    test('fails clearly when the desktop is offline', () async {
      final source = FakeCaptureTunnelSource(connected: false);
      final platform = FakeCapturePlatform();
      final controller = PhoneCaptureController(
        source: source,
        platform: platform,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);

      await controller.initialize();
      await controller.enable();

      expect(controller.phase, CapturePhase.idle);
      expect(controller.lastError, contains('Connect to the desktop'));
      expect(controller.proxyRunning, isFalse);
      expect(
        platform.calls.where((call) => call.startsWith('startVpn')),
        isEmpty,
      );
    });

    test('refuses unsupported Android versions', () async {
      final controller = PhoneCaptureController(
        source: FakeCaptureTunnelSource(),
        platform: FakeCapturePlatform(
          supported: false,
          message: 'On-device capture needs Android 10 (API 29) or newer.',
        ),
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);

      await controller.initialize();
      await controller.enable();

      expect(controller.phase, CapturePhase.unsupported);
      expect(controller.lastError, contains('Android 10'));
    });
  });

  group('PhoneCaptureController enable/disable', () {
    test('starts the proxy before the VPN and stops the VPN first', () async {
      final source = FakeCaptureTunnelSource();
      final platform = FakeCapturePlatform();
      final controller = PhoneCaptureController(
        source: source,
        platform: platform,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);
      await controller.initialize();

      platform.onStartVpn = (port) {
        expect(controller.proxyRunning, isTrue);
        expect(controller.proxyPort, port);
      };
      await controller.enable();

      expect(controller.phase, CapturePhase.active);
      expect(controller.proxyRunning, isTrue);
      expect(controller.vpnActive, isTrue);
      expect(platform.startedPort, controller.proxyPort);
      expect(
        platform.calls.indexOf('ensureVpnPermission'),
        lessThan(
          platform.calls.indexWhere((call) => call.startsWith('startVpn')),
        ),
      );

      platform.calls.clear();
      platform.onStopVpn = () {
        expect(controller.proxyRunning, isTrue);
      };
      await controller.disable();

      expect(controller.phase, CapturePhase.idle);
      expect(controller.proxyRunning, isFalse);
      expect(controller.vpnActive, isFalse);
      expect(platform.calls, ['stopVpn']);
    });

    test('tears the proxy down when the VPN fails to start', () async {
      final source = FakeCaptureTunnelSource();
      final platform = FakeCapturePlatform(
        startError: const CapturePlatformException('VPN refused'),
      );
      final controller = PhoneCaptureController(
        source: source,
        platform: platform,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);
      await controller.initialize();

      await controller.enable();

      expect(controller.phase, CapturePhase.error);
      expect(controller.lastError, contains('VPN refused'));
      expect(controller.proxyRunning, isFalse);
      expect(platform.calls, contains('stopVpn'));
    });

    test('stops capture when the desktop connection closes', () async {
      final source = FakeCaptureTunnelSource();
      final platform = FakeCapturePlatform();
      final connection = ChangeNotifier();
      final controller = PhoneCaptureController(
        source: source,
        platform: platform,
        connectionState: connection,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);
      addTearDown(connection.dispose);
      await controller.initialize();
      await controller.enable();
      expect(controller.phase, CapturePhase.active);

      source.connected = false;
      connection.notifyListeners();
      await settle();

      expect(controller.phase, CapturePhase.idle);
      expect(controller.proxyRunning, isFalse);
      expect(controller.notice, contains('desktop connection'));
      expect(platform.calls, contains('stopVpn'));
    });

    test('stops the proxy if Android turns the VPN off', () async {
      final source = FakeCaptureTunnelSource();
      final platform = FakeCapturePlatform();
      final controller = PhoneCaptureController(
        source: source,
        platform: platform,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);
      await controller.initialize();
      await controller.enable();

      platform.status = const VpnRuntimeStatus(state: VpnRuntimeState.disabled);
      await controller.refreshStatus();

      expect(controller.phase, CapturePhase.idle);
      expect(controller.proxyRunning, isFalse);
      expect(controller.notice, contains('turned off'));
    });

    test('never logs during enable and disable', () async {
      final logs = <String>[];
      final platform = FakeCapturePlatform();
      final controller = PhoneCaptureController(
        source: FakeCaptureTunnelSource(),
        platform: platform,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);

      await runZoned(
        () async {
          await controller.initialize();
          await controller.enable();
          await controller.disable();
        },
        zoneSpecification: ZoneSpecification(
          print: (self, parent, zone, line) => logs.add(line),
        ),
      );

      expect(logs, isEmpty);
    });
  });

  test('capture stops when the link check finds the desktop gone', () async {
    final link = ValueNotifier(0);
    final source = FakeCaptureTunnelSource();
    source.onCheckLink = () {
      source.connected = false;
      link.value++;
    };
    final platform = FakeCapturePlatform();
    final controller = PhoneCaptureController(
      source: source,
      platform: platform,
      connectionState: link,
      linkCheckInterval: const Duration(milliseconds: 10),
      proxyFactory: FakeCaptureProxy.new,
    );
    addTearDown(controller.dispose);
    await controller.enable();
    expect(controller.isActive, isTrue);

    await Future<void>.delayed(const Duration(milliseconds: 60));

    expect(controller.phase, CapturePhase.idle);
    expect(controller.notice, contains('desktop connection'));
    expect(platform.calls, contains('stopVpn'));
  });

  test('shows the CA as installed once Android trusts it', () async {
    final platform = FakeCapturePlatform();
    final controller = PhoneCaptureController(
      source: FakeCaptureTunnelSource(),
      platform: platform,
      statusPollInterval: null,
      proxyFactory: FakeCaptureProxy.new,
    );
    addTearDown(controller.dispose);
    await controller.initialize();
    await controller.refreshCaStatus();
    expect(controller.caState, CaptureCaState.unknown);

    platform.caInstalled = true;
    await controller.refreshCaStatus();
    expect(controller.caState, CaptureCaState.installed);

    platform.caInstalled = false;
    await controller.refreshCaStatus();
    expect(controller.caState, CaptureCaState.unknown);
  });

  group('PhoneCaptureController CA install', () {
    test('writes the CA to cache and opens the Android installer', () async {
      final directory = await Directory.systemTemp.createTemp('htk-ca-test');
      addTearDown(() => directory.delete(recursive: true));
      final source = FakeCaptureTunnelSource();
      final platform = FakeCapturePlatform(cachePath: directory.path);
      final controller = PhoneCaptureController(
        source: source,
        platform: platform,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);
      await controller.initialize();

      await controller.installCaCertificate();

      expect(controller.caState, CaptureCaState.promptOpened);
      final file = File('${directory.path}/htk-ca.pem');
      expect(await file.exists(), isTrue);
      expect(await file.readAsString(), contains('BEGIN CERTIFICATE'));
      expect(platform.installedPath, file.path);
      expect(controller.caPath, file.path);
      expect(
        controller.caFingerprint,
        'BD:7F:32:57:8C:72:34:3B:DB:2F:56:A6:B3:20:ED:68:'
        'A0:8A:3C:31:F7:ED:CE:30:6A:59:5F:55:AA:15:02:E5',
      );
      expect(platform.calls, contains('installCaCertificate'));
    });

    test('reports the manual Android 11+ CA install flow', () async {
      final directory = await Directory.systemTemp.createTemp('htk-ca-test');
      addTearDown(() => directory.delete(recursive: true));
      final source = FakeCaptureTunnelSource();
      final platform =
          FakeCapturePlatform(cachePath: directory.path, manualCaInstall: true)
            ..caInstallResult = const CaInstallResult(
              manual: true,
              file: 'Download/htk-ca-1a2b3c4d.crt',
            );
      final controller = PhoneCaptureController(
        source: source,
        platform: platform,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);
      await controller.initialize();

      await controller.installCaCertificate();

      expect(controller.manualCaInstall, isTrue);
      expect(controller.caState, CaptureCaState.manualInstall);
      expect(controller.notice, contains('Download/htk-ca-1a2b3c4d.crt'));
      expect(controller.caFileName, 'htk-ca-1a2b3c4d.crt');
      expect(controller.notice, contains('Encryption & credentials'));
      expect(platform.installedPath, isNotNull);

      await controller.openCaSettings();

      expect(platform.openSettingsCalls, 1);
      expect(platform.calls, contains('openCaSettings'));
    });

    test('surfaces a CA fetch failure without installing anything', () async {
      final source = FakeCaptureTunnelSource()
        ..caError = const CompanionException(
          CompanionFailure.unavailable,
          'Cannot reach the desktop.',
        );
      final platform = FakeCapturePlatform();
      final controller = PhoneCaptureController(
        source: source,
        platform: platform,
        statusPollInterval: null,
        proxyFactory: FakeCaptureProxy.new,
      );
      addTearDown(controller.dispose);
      await controller.initialize();

      await controller.installCaCertificate();

      expect(controller.caState, CaptureCaState.error);
      expect(controller.lastError, contains('Cannot reach the desktop'));
      expect(platform.installedPath, isNull);
      expect(platform.calls, isNot(contains('installCaCertificate')));
    });
  });
}
