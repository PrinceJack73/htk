import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_companion/src/capture/capture_platform.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('htk/capture');
  const platform = MethodChannelCapturePlatform(
    channel: channel,
    isAndroidOverride: true,
  );

  void mock(Future<Object?> Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, handler);
  }

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('Android 9 reports unsupported even while the VPN is stopped', () async {
    mock((call) async {
      if (call.method == 'vpnStatus') {
        return <String, Object?>{
          'supported': false,
          'manualCaInstall': false,
          'state': 'disabled',
        };
      }
      return null;
    });

    final capabilities = await platform.capabilities();

    expect(capabilities.android, isTrue);
    expect(capabilities.supported, isFalse);
    expect(capabilities.message, contains('Android 10'));
    expect(capabilities.message, contains('capture is disabled'));
  });

  test('Android 11+ is supported and needs manual CA installation', () async {
    mock((call) async {
      if (call.method == 'vpnStatus') {
        return <String, Object?>{
          'supported': true,
          'manualCaInstall': true,
          'state': 'disabled',
        };
      }
      return null;
    });

    final capabilities = await platform.capabilities();

    expect(capabilities.supported, isTrue);
    expect(capabilities.manualCaInstall, isTrue);
  });

  test('parses the manual CA export result', () async {
    mock(
      (call) async => <String, Object?>{
        'manual': true,
        'file': 'Download/htk-companion-ca.crt',
      },
    );

    final result = await platform.installCaCertificate('/tmp/htk-ca.pem');

    expect(result.manual, isTrue);
    expect(result.file, 'Download/htk-companion-ca.crt');
  });

  test('parses the direct Android 10 installer result', () async {
    mock((call) async => <String, Object?>{'manual': false, 'file': null});

    final result = await platform.installCaCertificate('/tmp/htk-ca.pem');

    expect(result.manual, isFalse);
    expect(result.file, isNull);
  });
}
