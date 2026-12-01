import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/har_import_page.dart';

Future<void> _pumpPage(
  WidgetTester tester, {
  required HarImportCallback onImport,
  ValueChanged<HarImportOutcome>? onImported,
  String? initialSource,
  bool autoImport = false,
}) async {
  tester.view.physicalSize = const Size(1200, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    HtkThemeScope(
      brightness: Brightness.dark,
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: MediaQuery(
          data: const MediaQueryData(size: Size(1200, 900)),
          child: HarImportPage(
            onImport: onImport,
            onImported: onImported,
            initialSource: initialSource,
            autoImport: autoImport,
          ),
        ),
      ),
    ),
  );
  await tester.pump();
}

void main() {
  testWidgets('pasted JSON is imported with the typed session name', (
    tester,
  ) async {
    HarImportRequest? seen;
    HarImportOutcome? imported;
    await _pumpPage(
      tester,
      onImport: (request) async {
        seen = request;
        return const HarImportOutcome(
          sessionId: 'sess_foo',
          sessionName: 'browser export',
          requestCount: 2,
        );
      },
      onImported: (outcome) => imported = outcome,
    );

    await tester.enterText(
      find.byKey(const ValueKey('har-import-source')),
      '{"log":{"version":"1.2","entries":[]}}',
    );
    await tester.enterText(
      find.byKey(const ValueKey('har-import-name')),
      'browser export',
    );
    await tester.tap(find.byKey(const ValueKey('har-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(seen, isNotNull);
    expect(seen!.isPaste, isTrue);
    expect(seen!.source, contains('"entries"'));
    expect(seen!.name, 'browser export');
    expect(imported?.sessionId, 'sess_foo');
    expect(
      find.text('Imported 2 requests into "browser export".'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('har-import-error')), findsNothing);
  });

  testWidgets('auto-imports a HAR supplied from the clipboard', (tester) async {
    HarImportRequest? seen;
    await _pumpPage(
      tester,
      initialSource: '{"log":{"version":"1.2","entries":[]}}',
      autoImport: true,
      onImport: (request) async {
        seen = request;
        return const HarImportOutcome(
          sessionId: 'sess_clip',
          sessionName: 'DevTools import',
          requestCount: 0,
        );
      },
    );
    await tester.pump();
    await tester.pump();

    expect(seen, isNotNull);
    expect(seen!.isPaste, isTrue);
    expect(seen!.source, contains('"entries"'));
  });

  testWidgets('a path source is passed through for the host to read', (
    tester,
  ) async {
    HarImportRequest? seen;
    await _pumpPage(
      tester,
      onImport: (request) async {
        seen = request;
        return const HarImportOutcome(
          sessionId: 'sess_bar',
          sessionName: 'from file',
          requestCount: 1,
        );
      },
    );

    await tester.enterText(
      find.byKey(const ValueKey('har-import-source')),
      '  /tmp/session.har  ',
    );
    await tester.tap(find.byKey(const ValueKey('har-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(seen!.isFile, isTrue);
    expect(seen!.source, '/tmp/session.har');
    expect(seen!.name, '');
    expect(find.text('Imported 1 request into "from file".'), findsOneWidget);
  });

  testWidgets('callback errors and empty sources stay on the page', (
    tester,
  ) async {
    var calls = 0;
    await _pumpPage(
      tester,
      onImport: (request) async {
        calls += 1;
        throw Exception('HAR entry 0: request.url is missing');
      },
    );

    // Empty input never reaches the host.
    await tester.tap(find.byKey(const ValueKey('har-import-submit')));
    await tester.pump();
    expect(calls, 0);
    expect(
      find.text('Paste a HAR document or enter a path to one.'),
      findsOneWidget,
    );

    await tester.enterText(
      find.byKey(const ValueKey('har-import-source')),
      '{"log":{}}',
    );
    await tester.tap(find.byKey(const ValueKey('har-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(calls, 1);
    expect(find.text('HAR entry 0: request.url is missing'), findsOneWidget);
    expect(find.byKey(const ValueKey('har-import-status')), findsNothing);
  });
}
