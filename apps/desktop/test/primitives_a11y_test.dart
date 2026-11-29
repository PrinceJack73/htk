import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/icons.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/tokens.dart';

/// Real app-shaped host: [WidgetsApp] supplies the Overlay (tooltip portals),
/// Tab traversal and focus scope the product uses. The theme scope sits above
/// it, as in `main.dart`.
Widget _app(Widget child) {
  return HtkThemeScope(
    brightness: Brightness.dark,
    child: WidgetsApp(
      color: const Color(0xFF0A0B0D),
      debugShowCheckedModeBanner: false,
      pageRouteBuilder: <T>(settings, builder) => PageRouteBuilder<T>(
        settings: settings,
        pageBuilder: (context, _, _) => builder(context),
      ),
      home: Center(child: child),
    ),
  );
}

bool _ringVisible(WidgetTester tester, Key key) {
  final ring = tester.widget<HtkFocusRing>(
    find.descendant(of: find.byKey(key), matching: find.byType(HtkFocusRing)),
  );
  return ring.visible;
}

int _visibleRings(WidgetTester tester) => tester
    .widgetList<HtkFocusRing>(find.byType(HtkFocusRing))
    .where((ring) => ring.visible)
    .length;

Future<void> _tab(WidgetTester tester) async {
  await tester.sendKeyEvent(LogicalKeyboardKey.tab);
  await tester.pump();
  // Focus-driven tooltips appear on the following frame.
  await tester.pump();
}

void main() {
  testWidgets(
    'Tab reaches buttons, the rail, toggles and tabs; keys activate',
    (tester) async {
      tester.view.physicalSize = const Size(900, 700);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final activated = <String>[];
      await tester.pumpWidget(
        _app(
          Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              HtkButton(
                key: const ValueKey('a11y-button'),
                label: 'Replay',
                tooltip: 'Send the request again',
                onPressed: () => activated.add('button'),
              ),
              RailButton(
                key: const ValueKey('a11y-rail'),
                icon: HtkIcon.globe,
                tooltip: 'Capture',
                shortcut: '⌘1',
                onTap: () => activated.add('rail'),
              ),
              HtkToggle(
                key: const ValueKey('a11y-toggle'),
                value: false,
                semanticLabel: 'Follow',
                onChanged: (value) => activated.add('toggle:$value'),
              ),
              HtkTab(
                key: const ValueKey('a11y-tab'),
                label: 'Body',
                selected: false,
                onTap: () => activated.add('tab'),
              ),
            ],
          ),
        ),
      );

      // Nothing has focus until Tab enters the page.
      expect(_visibleRings(tester), 0);

      await _tab(tester);
      expect(_ringVisible(tester, const ValueKey('a11y-button')), isTrue);
      // The tooltip doubles as the focus hint; no pointer involved.
      expect(find.text('Send the request again'), findsOneWidget);

      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(activated, ['button']);

      await _tab(tester);
      expect(_ringVisible(tester, const ValueKey('a11y-rail')), isTrue);
      expect(_visibleRings(tester), 1, reason: 'the previous ring is gone');
      expect(find.text('Capture'), findsOneWidget);
      expect(find.text('⌘1'), findsOneWidget);

      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(activated, ['button', 'rail']);

      await _tab(tester);
      expect(_ringVisible(tester, const ValueKey('a11y-toggle')), isTrue);
      await tester.sendKeyEvent(LogicalKeyboardKey.space);
      await tester.pump();
      expect(activated, ['button', 'rail', 'toggle:true']);

      await _tab(tester);
      expect(_ringVisible(tester, const ValueKey('a11y-tab')), isTrue);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(activated, ['button', 'rail', 'toggle:true', 'tab']);
    },
  );

  testWidgets('disabled controls are skipped by Tab', (tester) async {
    tester.view.physicalSize = const Size(900, 700);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final activated = <String>[];
    await tester.pumpWidget(
      _app(
        Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            HtkButton(
              key: const ValueKey('enabled-one'),
              label: 'First',
              onPressed: () => activated.add('first'),
            ),
            HtkButton(
              key: const ValueKey('disabled'),
              label: 'Disabled',
              onPressed: null,
            ),
            HtkButton(
              key: const ValueKey('enabled-two'),
              label: 'Second',
              onPressed: () => activated.add('second'),
            ),
            HtkToggle(
              key: const ValueKey('disabled-toggle'),
              value: true,
              onChanged: null,
              semanticLabel: 'Unavailable',
            ),
          ],
        ),
      ),
    );

    await _tab(tester);
    expect(_ringVisible(tester, const ValueKey('enabled-one')), isTrue);

    await _tab(tester);
    expect(
      _ringVisible(tester, const ValueKey('enabled-two')),
      isTrue,
      reason: 'the disabled button is not in the traversal order',
    );

    // Tab from the last enabled control leaves the group rather than landing
    // on the disabled toggle.
    await _tab(tester);
    expect(_ringVisible(tester, const ValueKey('disabled-toggle')), isFalse);
  });

  testWidgets('semantics expose button, selected, toggled and labels', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(900, 700);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final semantics = tester.ensureSemantics();

    await tester.pumpWidget(
      _app(
        Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            HtkButton(
              key: const ValueKey('sem-button'),
              label: 'Replay',
              onPressed: () {},
            ),
            HtkButton(
              key: const ValueKey('sem-disabled'),
              label: 'Reset all',
              onPressed: null,
            ),
            RailButton(
              key: const ValueKey('sem-rail'),
              icon: HtkIcon.globe,
              tooltip: 'Capture',
              selected: true,
              onTap: () {},
            ),
            HtkToggle(
              key: const ValueKey('sem-toggle'),
              value: true,
              semanticLabel: 'Follow',
              onChanged: (_) {},
            ),
            HtkTab(
              key: const ValueKey('sem-tab'),
              label: 'Headers',
              count: 4,
              selected: true,
              onTap: () {},
            ),
          ],
        ),
      ),
    );

    final button = tester.getSemantics(
      find.byKey(const ValueKey('sem-button')),
    );
    expect(button.label, 'Replay');
    expect(button.flagsCollection.isButton, isTrue);
    expect(button.flagsCollection.isEnabled.toBoolOrNull(), isTrue);

    final disabled = tester.getSemantics(
      find.byKey(const ValueKey('sem-disabled')),
    );
    expect(disabled.flagsCollection.isButton, isTrue);
    expect(disabled.flagsCollection.isEnabled.toBoolOrNull(), isFalse);

    final rail = tester.getSemantics(find.byKey(const ValueKey('sem-rail')));
    expect(rail.label, 'Capture');
    expect(rail.flagsCollection.isButton, isTrue);
    expect(rail.flagsCollection.isSelected.toBoolOrNull(), isTrue);

    final toggle = tester.getSemantics(
      find.byKey(const ValueKey('sem-toggle')),
    );
    expect(toggle.label, 'Follow');
    expect(toggle.flagsCollection.isToggled.toBoolOrNull(), isTrue);

    final tab = tester.getSemantics(find.byKey(const ValueKey('sem-tab')));
    expect(tab.label, 'Headers, 4 items');
    expect(tab.flagsCollection.isButton, isTrue);
    expect(tab.flagsCollection.isSelected.toBoolOrNull(), isTrue);
    semantics.dispose();
  });

  testWidgets('focus ring uses signal, not the hover or selected fill', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(900, 700);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    await tester.pumpWidget(
      _app(
        RailButton(
          key: const ValueKey('ring-rail'),
          icon: HtkIcon.globe,
          tooltip: 'Capture',
          selected: true,
          onTap: () {},
        ),
      ),
    );
    await _tab(tester);

    final ring = tester.widget<HtkFocusRing>(
      find.descendant(
        of: find.byKey(const ValueKey('ring-rail')),
        matching: find.byType(HtkFocusRing),
      ),
    );
    expect(ring.visible, isTrue);
    // The selection fill stays signal.dim; the ring is a separate outline.
    expect(ring.inset, isFalse);
  });
}
