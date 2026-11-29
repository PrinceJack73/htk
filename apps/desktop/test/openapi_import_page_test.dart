import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/openapi_import_page.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/openapi.dart';

ApiCollection _collection({
  String name = 'Pets',
  int requests = 1,
  int folders = 0,
}) {
  final requestItems = <ApiItem>[
    for (var index = 0; index < requests; index++)
      ApiRequest(
        id: 'req_$index',
        name: 'Request $index',
        spec: ApiRequestSpec(url: '{{baseUrl}}/pets/$index'),
      ),
  ];
  return ApiCollection(
    id: 'col_imported',
    name: name,
    variables: [ApiKeyValue(key: 'baseUrl', value: 'https://api.test')],
    items: [
      for (var index = 0; index < folders; index++)
        ApiFolder(
          id: 'fld_$index',
          name: 'Folder $index',
          items: index == 0 ? requestItems : <ApiItem>[],
        ),
      if (folders == 0) ...requestItems,
    ],
  );
}

Future<void> _pumpPage(
  WidgetTester tester, {
  required OpenApiImportCallback onImport,
  ValueChanged<ApiCollection>? onImported,
  VoidCallback? onClose,
  Brightness brightness = Brightness.dark,
}) async {
  tester.view.physicalSize = const Size(1200, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    HtkThemeScope(
      brightness: brightness,
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: MediaQuery(
          data: const MediaQueryData(size: Size(1200, 900)),
          child: OpenApiImportPage(
            onImport: onImport,
            onImported: onImported,
            onClose: onClose,
          ),
        ),
      ),
    ),
  );
  await tester.pump();
}

void main() {
  testWidgets('pasted JSON is imported and reported with counts', (
    tester,
  ) async {
    final collection = _collection(requests: 1, folders: 1);
    String? seenSource;
    String? seenName;
    ApiCollection? imported;
    await _pumpPage(
      tester,
      onImport: (source, name) async {
        seenSource = source;
        seenName = name;
        return OpenApiImportResult(collection: collection);
      },
      onImported: (value) => imported = value,
    );

    await tester.enterText(
      find.byKey(const ValueKey('openapi-import-source')),
      '{"openapi":"3.0.3","paths":{}}',
    );
    await tester.enterText(
      find.byKey(const ValueKey('openapi-import-name')),
      'Pets import',
    );
    await tester.tap(find.byKey(const ValueKey('openapi-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(seenSource, '{"openapi":"3.0.3","paths":{}}');
    expect(seenName, 'Pets import');
    expect(imported, same(collection));
    expect(
      find.text('Imported 1 request in 1 folder into "Pets".'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('openapi-import-error')), findsNothing);
  });

  testWidgets('a path source is passed through for the host to read', (
    tester,
  ) async {
    String? seenSource;
    await _pumpPage(
      tester,
      onImport: (source, name) async {
        seenSource = source;
        return OpenApiImportResult(collection: _collection(requests: 2));
      },
    );

    await tester.enterText(
      find.byKey(const ValueKey('openapi-import-source')),
      '  /tmp/openapi.json  ',
    );
    await tester.tap(find.byKey(const ValueKey('openapi-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(seenSource, '/tmp/openapi.json');
    expect(
      find.text('Imported 2 requests in 0 folders into "Pets".'),
      findsOneWidget,
    );
  });

  testWidgets('warnings show the first 20 and an and-N-more line', (
    tester,
  ) async {
    await _pumpPage(
      tester,
      onImport: (source, name) async => OpenApiImportResult(
        collection: _collection(requests: 2),
        warnings: [for (var index = 0; index < 22; index++) 'warning $index'],
      ),
    );

    await tester.enterText(
      find.byKey(const ValueKey('openapi-import-source')),
      '{"openapi":"3.0.3"}',
    );
    await tester.tap(find.byKey(const ValueKey('openapi-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('openapi-import-warning-0')), findsOne);
    expect(find.byKey(const ValueKey('openapi-import-warning-19')), findsOne);
    expect(
      find.byKey(const ValueKey('openapi-import-warning-20')),
      findsNothing,
    );
    expect(find.text('• warning 0'), findsOneWidget);
    expect(find.text('and 2 more warnings.'), findsOneWidget);
    expect(find.text('WARNINGS (22)'), findsOneWidget);
  });

  testWidgets('empty and failing imports stay on the page with an error', (
    tester,
  ) async {
    var calls = 0;
    await _pumpPage(
      tester,
      onImport: (source, name) async {
        calls++;
        throw const FormatException(
          'Not an OpenAPI 3 document: the "openapi" field is missing.',
        );
      },
    );

    await tester.tap(find.byKey(const ValueKey('openapi-import-submit')));
    await tester.pump();
    expect(calls, 0);
    expect(
      find.text(
        'Paste an OpenAPI 3 JSON or YAML document or enter a path to one.',
      ),
      findsOneWidget,
    );

    await tester.enterText(
      find.byKey(const ValueKey('openapi-import-source')),
      '{"info":{}}',
    );
    await tester.tap(find.byKey(const ValueKey('openapi-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(calls, 1);
    expect(
      find.text('Not an OpenAPI 3 document: the "openapi" field is missing.'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('openapi-import-status')), findsNothing);
  });

  testWidgets('the import button is busy and cannot run twice', (tester) async {
    final completer = Completer<OpenApiImportResult>();
    var calls = 0;
    await _pumpPage(
      tester,
      onImport: (source, name) {
        calls++;
        return completer.future;
      },
    );

    await tester.enterText(
      find.byKey(const ValueKey('openapi-import-source')),
      '{"openapi":"3.0.3"}',
    );
    await tester.tap(find.byKey(const ValueKey('openapi-import-submit')));
    await tester.pump();

    expect(find.text('Importing…'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('openapi-import-submit')));
    await tester.pump();
    expect(calls, 1);

    completer.complete(
      OpenApiImportResult(collection: _collection(requests: 3)),
    );
    await tester.pump();
    await tester.pump();

    expect(
      find.text('Imported 3 requests in 0 folders into "Pets".'),
      findsOneWidget,
    );
    expect(find.text('Import'), findsOneWidget);
  });

  testWidgets('close is optional and calls the host when present', (
    tester,
  ) async {
    var closed = 0;
    await _pumpPage(
      tester,
      onImport: (source, name) async =>
          OpenApiImportResult(collection: _collection()),
      onClose: () => closed++,
    );

    await tester.tap(find.byKey(const ValueKey('openapi-import-close')));
    await tester.pump();
    expect(closed, 1);
  });

  testWidgets('the panel exposes button semantics and works in light mode', (
    tester,
  ) async {
    final handle = tester.ensureSemantics();
    await _pumpPage(
      tester,
      brightness: Brightness.light,
      onImport: (source, name) async =>
          OpenApiImportResult(collection: _collection()),
      onClose: () {},
    );

    expect(find.bySemanticsLabel('Import'), findsOneWidget);
    expect(find.bySemanticsLabel('Close'), findsOneWidget);
    expect(find.byKey(const ValueKey('openapi-import-source')), findsOne);
    expect(find.byKey(const ValueKey('openapi-import-name')), findsOne);
    handle.dispose();
  });
}
