import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_companion/src/pairing/deep_link.dart';
import 'package:htk_companion/src/screens/pair_screen.dart';
import 'package:htk_companion/src/state/companion_controller.dart';
import 'package:htk_companion/src/storage/companion_store.dart';

import 'support/pump.dart';

const _link =
    'htk://pair?host=127.0.0.1&port=8091&id=pair_1&code=123456'
    '&fp=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('PlatformPairingLinkSource', () {
    const channel = PlatformPairingLinkSource.channel;

    tearDown(() {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });

    testWidgets('delivers the launch link and then signals ready', (
      tester,
    ) async {
      final calls = <String>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            calls.add(call.method);
            if (call.method == 'getInitialLink') return _link;
            return null;
          });

      final source = PlatformPairingLinkSource();
      final received = <String>[];
      await source.start(received.add);

      expect(received, [_link]);
      expect(calls, ['getInitialLink', 'ready']);
      await source.dispose();
    });

    testWidgets('forwards links opened while the app is running', (
      tester,
    ) async {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async => null);

      final source = PlatformPairingLinkSource();
      final received = <String>[];
      await source.start(received.add);

      const codec = StandardMethodCodec();
      await TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .handlePlatformMessage(
            channel.name,
            codec.encodeMethodCall(const MethodCall('link', _link)),
            (_) {},
          );
      await tester.pump();

      expect(received, [_link]);
      await source.dispose();
    });

    testWidgets('a MemoryPairingLinkSource delivers synchronously', (
      tester,
    ) async {
      final source = MemoryPairingLinkSource();
      final received = <String>[];
      await source.start(received.add);
      source.open(_link);
      expect(received, [_link]);
      expect(source.received, [_link]);
      await source.dispose();
    });
  });

  group('pairing deep links in the app', () {
    testWidgets('a link opened at launch prefills the paste form', (
      tester,
    ) async {
      final links = MemoryPairingLinkSource();
      final controller = CompanionController(store: MemoryCompanionStore());
      addTearDown(controller.dispose);
      await controller.start();

      await pumpApp(tester, controller, linkSource: links);
      links.open(_link);
      await tester.pump();

      expect(find.text(_link), findsOneWidget);
      expect(find.byType(PairScreen), findsOneWidget);
    });

    testWidgets('pair screen applies a later link exactly once', (
      tester,
    ) async {
      final controller = CompanionController(store: MemoryCompanionStore());
      addTearDown(controller.dispose);

      await pumpScreen(
        tester,
        controller,
        PairScreen(controller: controller, initialLink: _link),
      );
      expect(find.text(_link), findsOneWidget);

      const second =
          'htk://pair?host=192.168.1.4&port=9000&id=pair_2&code=654321'
          '&fp=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
      await pumpScreen(
        tester,
        controller,
        PairScreen(controller: controller, initialLink: second),
      );
      expect(find.text(_link), findsNothing);
      expect(find.text(second), findsOneWidget);
    });
  });
}
