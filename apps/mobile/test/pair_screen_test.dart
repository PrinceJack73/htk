import 'package:flutter_test/flutter_test.dart';
import 'package:htk_companion/src/connection/errors.dart';
import 'package:htk_companion/src/design/widgets.dart';
import 'package:htk_companion/src/pairing/fingerprint.dart';
import 'package:htk_companion/src/state/companion_controller.dart';
import 'package:htk_companion/src/storage/companion_store.dart';
import 'package:material_ui/material_ui.dart';

import 'support/fakes.dart';
import 'support/pump.dart';

const _fingerprint =
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

void main() {
  testWidgets('pair form validates link and manual input', (tester) async {
    final store = MemoryCompanionStore();
    final gateway = FakePairingGateway(result: testCompanion());
    final controller = CompanionController(
      store: store,
      clientFactory: (_) => FakeCompanionClient(),
      pairingFactory: (_) => gateway,
      deviceName: () => 'Test iPhone',
      deviceKey: () => 'key',
    );
    await controller.start();
    await pumpApp(tester, controller);

    expect(find.text('Pair with desktop'), findsWidgets);

    await tester.tap(find.widgetWithText(HtkButton, 'Pair with desktop'));
    await tester.pump();
    expect(find.text('Paste a pairing link first.'), findsOneWidget);

    await tester.tap(find.text('Manual'));
    await tester.pumpAndSettle();

    await tester.enterText(find.byType(TextField).at(0), 'desktop.local');
    await tester.enterText(find.byType(TextField).at(1), '8091');
    await tester.enterText(find.byType(TextField).at(2), 'pair-1');
    await tester.enterText(find.byType(TextField).at(3), '123456');
    await tester.enterText(find.byType(TextField).at(4), 'not-a-fingerprint');

    await tester.ensureVisible(
      find.widgetWithText(HtkButton, 'Pair with desktop'),
    );
    await tester.tap(find.widgetWithText(HtkButton, 'Pair with desktop'));
    await tester.pump();

    expect(
      find.text('Fingerprint must be 64 hexadecimal characters.'),
      findsOneWidget,
    );
    expect(store.value, isNull);

    await tester.enterText(
      find.byType(TextField).at(4),
      Fingerprint.format(_fingerprint),
    );
    await tester.ensureVisible(
      find.widgetWithText(HtkButton, 'Pair with desktop'),
    );
    await tester.tap(find.widgetWithText(HtkButton, 'Pair with desktop'));
    await tester.pumpAndSettle();

    expect(controller.status, CompanionStatus.connected);
    expect(store.value, isNotNull);
    expect(gateway.claimedDeviceName, 'Test iPhone');
    expect(find.text('Sessions'), findsWidgets);
  });

  testWidgets('a failed pairing shows the desktop message', (tester) async {
    final controller = CompanionController(
      store: MemoryCompanionStore(),
      clientFactory: (_) => FakeCompanionClient(),
      pairingFactory: (_) =>
          FakePairingGateway(
        error: const CompanionException(
          CompanionFailure.rejected,
          'Code expired',
        ),
      ),
    );
    await controller.start();
    await pumpApp(tester, controller);

    await tester.enterText(
      find.byType(TextField).first,
      'htk://pair?host=desk.local&port=8091&id=pair-1&code=123456'
      '&fp=$_fingerprint',
    );
    await tester.tap(find.widgetWithText(HtkButton, 'Pair with desktop'));
    await tester.pumpAndSettle();

    expect(find.text('Code expired'), findsOneWidget);
    expect(controller.status, CompanionStatus.unpaired);
  });
}
