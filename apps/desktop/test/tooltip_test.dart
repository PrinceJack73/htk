import 'package:flutter/gestures.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/icons.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/design/tooltip.dart';

Widget _app(Widget child) {
  return HtkThemeScope(
    brightness: Brightness.dark,
    child: Directionality(
      textDirection: TextDirection.ltr,
      child: MediaQuery(
        data: const MediaQueryData(size: Size(800, 600)),
        child: Overlay(
          initialEntries: [OverlayEntry(builder: (_) => Center(child: child))],
        ),
      ),
    ),
  );
}

/// Production shape: the Navigator/Overlay is *outside* the app's
/// HtkThemeScope, so overlay children cannot read the theme from context.
Widget _overlayAboveTheme(Widget child) {
  return Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(800, 600)),
      child: Overlay(
        initialEntries: [
          OverlayEntry(
            builder: (_) => HtkThemeScope(
              brightness: Brightness.dark,
              child: Center(child: child),
            ),
          ),
        ],
      ),
    ),
  );
}

void main() {
  testWidgets('renders when the Overlay sits above the theme scope', (
    tester,
  ) async {
    await tester.pumpWidget(
      _overlayAboveTheme(
        const HtkTooltip(
          message: 'Capture',
          child: SizedBox(width: 80, height: 28),
        ),
      ),
    );

    final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await gesture.addPointer(location: Offset.zero);
    await tester.pump();
    await gesture.moveTo(tester.getCenter(find.byType(SizedBox).first));
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();

    expect(find.text('Capture'), findsOneWidget);
    await gesture.removePointer();
  });

  testWidgets('shows the message and shortcut after the hover delay', (
    tester,
  ) async {
    await tester.pumpWidget(
      _app(
        HtkTooltip(
          message: 'Copy response body',
          shortcut: '⌘C',
          child: const SizedBox(width: 80, height: 28),
        ),
      ),
    );

    final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await gesture.addPointer(location: Offset.zero);
    await tester.pump();
    await gesture.moveTo(tester.getCenter(find.byType(SizedBox).first));
    await tester.pump();

    expect(find.text('Copy response body'), findsNothing);

    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();

    expect(find.text('Copy response body'), findsOneWidget);
    expect(find.text('⌘C'), findsOneWidget);

    await gesture.moveTo(const Offset(700, 500));
    await tester.pump();
    expect(find.text('Copy response body'), findsNothing);

    await gesture.removePointer();
  });

  testWidgets('does not show when disabled', (tester) async {
    await tester.pumpWidget(
      _app(
        const HtkTooltip(
          message: 'Hidden',
          enabled: false,
          child: SizedBox(width: 80, height: 28),
        ),
      ),
    );

    final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await gesture.addPointer(location: Offset.zero);
    await tester.pump();
    await gesture.moveTo(tester.getCenter(find.byType(SizedBox).first));
    await tester.pump(const Duration(milliseconds: 500));
    await tester.pump();

    expect(find.text('Hidden'), findsNothing);
    await gesture.removePointer();
  });

  testWidgets('RailButton exposes its tooltip and semantic label', (
    tester,
  ) async {
    await tester.pumpWidget(
      _app(const RailButton(icon: HtkIcon.globe, tooltip: 'Capture')),
    );

    final semantics = tester.ensureSemantics();
    expect(find.bySemanticsLabel('Capture'), findsOneWidget);
    semantics.dispose();

    final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await gesture.addPointer(location: Offset.zero);
    await tester.pump();
    await gesture.moveTo(tester.getCenter(find.byType(RailButton)));
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();

    expect(find.text('Capture'), findsOneWidget);
    await gesture.removePointer();
  });

  testWidgets('HtkButton shows a tooltip only when requested', (tester) async {
    await tester.pumpWidget(
      _app(
        HtkButton(label: 'Replay', tooltip: 'Send the stored request again'),
      ),
    );

    final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await gesture.addPointer(location: Offset.zero);
    await tester.pump();
    await gesture.moveTo(tester.getCenter(find.text('Replay')));
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();

    expect(find.text('Send the stored request again'), findsOneWidget);
    await gesture.removePointer();
  });

  testWidgets('shows immediately on focus and hides on blur', (tester) async {
    var focused = false;
    late StateSetter setHost;
    await tester.pumpWidget(
      _app(
        StatefulBuilder(
          builder: (context, setState) {
            setHost = setState;
            return HtkTooltip(
              message: 'Capture',
              shortcut: '⌘1',
              focused: focused,
              child: const SizedBox(width: 80, height: 28),
            );
          },
        ),
      ),
    );

    expect(find.text('Capture'), findsNothing);

    setHost(() => focused = true);
    await tester.pump();
    await tester.pump();
    // Focus shows the bubble at once; there is no 350 ms hover delay.
    expect(find.text('Capture'), findsOneWidget);
    expect(find.text('⌘1'), findsOneWidget);

    setHost(() => focused = false);
    await tester.pump();
    await tester.pump();
    expect(find.text('Capture'), findsNothing);
  });
}
