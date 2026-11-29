/// Real macOS shell check: rail tooltips attach to the Navigator overlay and
/// the rail appearance button switches the persisted palette.
library;

import 'package:flutter/gestures.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/main.dart';
import 'package:htk_desktop/src/ui/appearance.dart';

void main() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('rail tooltip and appearance toggle work in the app shell', (
    tester,
  ) async {
    await binding.setSurfaceSize(const Size(1440, 900));
    addTearDown(() => binding.setSurfaceSize(null));

    final appearance = AppearanceController(mode: AppThemeMode.dark);
    addTearDown(appearance.dispose);

    await tester.pumpWidget(HtkApp(appearance: appearance));
    await tester.pump(const Duration(milliseconds: 600));

    // Hover an icon-only rail button: the tooltip must appear above the route
    // content, which is only possible when the screen lives under the Overlay.
    final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await gesture.addPointer(location: Offset.zero);
    await tester.pump();
    await gesture.moveTo(
      tester.getCenter(find.byKey(const ValueKey('rail-pause'))),
    );
    await tester.pump(const Duration(milliseconds: 500));
    await tester.pump();

    expect(find.text('Paused exchanges'), findsOneWidget);

    await gesture.moveTo(const Offset(900, 800));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('Paused exchanges'), findsNothing);
    await gesture.removePointer();

    // The appearance button flips dark -> light and the palette follows.
    expect(HtkPalettes.of(appearance.resolve(Brightness.dark)), isNotNull);
    await tester.tap(find.byKey(const ValueKey('rail-appearance')));
    await tester.pump();
    expect(appearance.mode, AppThemeMode.light);

    final theme = _themeOf(
      tester.element(find.byKey(const ValueKey('rail-pause'))),
    );
    expect(theme.brightness, Brightness.light);
    expect(theme.c.canvas, HtkPalettes.light.canvas);
  });
}

HtkTheme _themeOf(Element element) {
  HtkTheme? found;
  element.visitAncestorElements((ancestor) {
    final widget = ancestor.widget;
    if (widget is HtkTheme) {
      found = widget;
      return false;
    }
    return true;
  });
  return found!;
}
