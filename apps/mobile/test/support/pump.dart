import 'package:flutter_test/flutter_test.dart';
import 'package:htk_companion/src/app.dart';
import 'package:htk_companion/src/capture/phone_capture_controller.dart';
import 'package:htk_companion/src/design/tokens.dart';
import 'package:htk_companion/src/pairing/deep_link.dart';
import 'package:htk_companion/src/state/companion_controller.dart';
import 'package:material_ui/material_ui.dart';

/// Pumps a screen inside the design-system theme without the app router.
Future<void> pumpScreen(
  WidgetTester tester,
  CompanionController? controller,
  Widget screen,
) async {
  await tester.pumpWidget(
    HtkThemeScope(
      brightness: Brightness.dark,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: buildHtkTheme(HtkPalettes.dark),
        home: screen,
      ),
    ),
  );
  await tester.pump();
}

/// Pumps the real app shell around an already-started controller.
Future<void> pumpApp(
  WidgetTester tester,
  CompanionController controller, {
  PairingLinkSource? linkSource,
  PhoneCaptureController? capture,
}) async {
  await tester.pumpWidget(
    HtkCompanionApp(
      controller: controller,
      startController: false,
      linkSource: linkSource,
      captureController: capture,
    ),
  );
  await tester.pump();
}
