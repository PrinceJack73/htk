import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/src/ui/appearance.dart';

Widget _host(
  AppearanceController appearance,
  Brightness platform, {
  void Function(Brightness brightness)? onBrightness,
}) {
  return MediaQuery(
    data: MediaQueryData(platformBrightness: platform),
    child: Directionality(
      textDirection: TextDirection.ltr,
      child: HtkThemeHost(
        appearance: appearance,
        child: Builder(
          builder: (context) {
            final theme = HtkTheme.of(context);
            onBrightness?.call(theme.brightness);
            return Text(
              '${theme.brightness.name}:${theme.c.canvas.toARGB32()}',
            );
          },
        ),
      ),
    ),
  );
}

void main() {
  group('AppearanceStore', () {
    test('missing and malformed files fall back to system', () {
      final dir = Directory.systemTemp.createTempSync('htk-appearance-');
      addTearDown(() => dir.deleteSync(recursive: true));
      final store = AppearanceStore(path: '${dir.path}/ui.json');

      expect(store.load(), AppThemeMode.system);

      File(store.path).writeAsStringSync('not json');
      expect(store.load(), AppThemeMode.system);

      File(store.path).writeAsStringSync('{"theme":"purple"}');
      expect(store.load(), AppThemeMode.system);
    });

    test('round-trips the selected mode', () async {
      final dir = Directory.systemTemp.createTempSync('htk-appearance-');
      addTearDown(() => dir.deleteSync(recursive: true));
      final store = AppearanceStore(path: '${dir.path}/nested/ui.json');

      await store.save(AppThemeMode.light);
      expect(store.load(), AppThemeMode.light);

      await store.save(AppThemeMode.dark);
      expect(store.load(), AppThemeMode.dark);
      expect(File(store.path).readAsStringSync(), contains('"theme": "dark"'));
    });
  });

  group('AppearanceController', () {
    test('resolves system and explicit choices', () {
      final controller = AppearanceController(mode: AppThemeMode.system);
      addTearDown(controller.dispose);

      expect(controller.resolve(Brightness.dark), Brightness.dark);
      expect(controller.resolve(Brightness.light), Brightness.light);

      controller.setMode(AppThemeMode.light);
      expect(controller.resolve(Brightness.dark), Brightness.light);
      controller.setMode(AppThemeMode.dark);
      expect(controller.resolve(Brightness.light), Brightness.dark);
    });

    test('toggle leaves system for the opposite visible theme', () async {
      final dir = Directory.systemTemp.createTempSync('htk-appearance-');
      addTearDown(() => dir.deleteSync(recursive: true));
      final store = AppearanceStore(path: '${dir.path}/ui.json');
      final controller = AppearanceController(store: store);
      addTearDown(controller.dispose);

      await controller.toggle(Brightness.dark);
      expect(controller.mode, AppThemeMode.light);
      expect(store.load(), AppThemeMode.light);

      await controller.toggle(Brightness.light);
      expect(controller.mode, AppThemeMode.dark);
    });

    test('notifies and records a persistence failure', () async {
      final dir = Directory.systemTemp.createTempSync('htk-appearance-');
      addTearDown(() => dir.deleteSync(recursive: true));
      // A directory at the target path makes the atomic rename fail.
      Directory('${dir.path}/ui.json').createSync();
      final controller = AppearanceController(
        store: AppearanceStore(path: '${dir.path}/ui.json'),
      );
      addTearDown(controller.dispose);

      var notifications = 0;
      controller.addListener(() => notifications++);

      await controller.setMode(AppThemeMode.light);

      expect(controller.mode, AppThemeMode.light);
      expect(controller.saveError, isNotNull);
      expect(notifications, greaterThanOrEqualTo(1));
    });
  });

  group('HtkThemeHost', () {
    testWidgets('follows the platform in system mode', (tester) async {
      final controller = AppearanceController();
      addTearDown(controller.dispose);
      var seen = Brightness.dark;

      await tester.pumpWidget(
        _host(controller, Brightness.dark, onBrightness: (b) => seen = b),
      );
      expect(seen, Brightness.dark);

      await tester.pumpWidget(
        _host(controller, Brightness.light, onBrightness: (b) => seen = b),
      );
      expect(seen, Brightness.light);
    });

    testWidgets('explicit light ignores a dark platform', (tester) async {
      final controller = AppearanceController(mode: AppThemeMode.light);
      addTearDown(controller.dispose);
      var seen = Brightness.dark;

      await tester.pumpWidget(
        _host(controller, Brightness.dark, onBrightness: (b) => seen = b),
      );

      expect(seen, Brightness.light);
      final text = tester.widget<Text>(find.byType(Text));
      expect(text.data, contains('light'));
      expect(
        text.data,
        contains(HtkPalettes.light.canvas.toARGB32().toString()),
      );
    });

    testWidgets('rebuilds when the mode changes', (tester) async {
      final controller = AppearanceController(mode: AppThemeMode.dark);
      addTearDown(controller.dispose);
      var seen = Brightness.light;

      await tester.pumpWidget(
        _host(controller, Brightness.dark, onBrightness: (b) => seen = b),
      );
      expect(seen, Brightness.dark);

      await controller.setMode(AppThemeMode.light);
      await tester.pump();

      expect(seen, Brightness.light);
    });
  });
}
