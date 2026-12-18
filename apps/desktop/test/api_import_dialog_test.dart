import 'dart:async';
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_import_dialog.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';

const String _openApiYaml = '''
openapi: 3.0.3
info:
  title: SadaHisab POS - APIs for the AI tools
  version: 0.1.0
servers:
  - url: "{baseUrl}"
    variables:
      baseUrl:
        default: http://localhost:5000/api
paths:
  /health:
    get:
      summary: Health
      responses:
        200:
          description: ok
''';

const String _harDocument = '''
{
  "log": {
    "version": "1.2",
    "creator": {"name": "DevTools", "version": "1.0"},
    "entries": [
      {
        "startedDateTime": "2026-01-01T00:00:00.000Z",
        "time": 12,
        "request": {
          "method": "GET",
          "url": "https://api.test/ping",
          "httpVersion": "HTTP/1.1",
          "headers": [],
          "queryString": [],
          "headersSize": -1,
          "bodySize": 0
        },
        "response": {
          "status": 200,
          "statusText": "OK",
          "httpVersion": "HTTP/1.1",
          "headers": [],
          "content": {"size": 0, "mimeType": "application/json"},
          "redirectURL": "",
          "headersSize": -1,
          "bodySize": 0
        },
        "cache": {},
        "timings": {"send": 0, "wait": 0, "receive": 0}
      }
    ]
  }
}
''';

const String _brunoDocument = '''
meta {
  name: Ping
  type: http
  seq: 1
}

get {
  url: https://api.test/ping
  body: none
  auth: none
}
''';

const String _requestlyDocument = '''
{
  "meta": {"version": "1.1.0"},
  "records": [
    {
      "id": "col_1",
      "name": "Payments",
      "type": "collection",
      "parentId": null,
      "deleted": false,
      "data": {}
    },
    {
      "id": "req_1",
      "name": "Create payment",
      "type": "api",
      "parentId": "col_1",
      "deleted": false,
      "data": {
        "type": "http",
        "request": {
          "url": "https://api.test/payments",
          "method": "POST",
          "headers": [],
          "queryParams": [],
          "contentType": "json",
          "body": {"contentType": "json", "raw": "{\\"amount\\":10}"}
        }
      }
    }
  ]
}
''';

Future<ApiWorkspaceController> _controller() async {
  final temp = Directory.systemTemp.createTempSync('htk-import-dialog');
  addTearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });
  final controller = ApiWorkspaceController(
    environmentStore: ApiEnvironmentStore(
      directory: '${temp.path}/api-environments',
      globalsPath: '${temp.path}/api-globals.json',
    ),
  );
  addTearDown(controller.dispose);
  return controller;
}

Future<void> _pumpDialog(
  WidgetTester tester,
  ApiWorkspaceController controller, {
  Future<String?> Function()? filePicker,
  Stream<List<String>>? fileDrops,
  Stream<bool>? fileDragActive,
  VoidCallback? onClosed,
}) async {
  tester.view.physicalSize = const Size(1280, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  var open = true;
  await tester.pumpWidget(
    HtkThemeScope(
      brightness: Brightness.dark,
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: MediaQuery(
          data: const MediaQueryData(size: Size(1280, 900)),
          child: StatefulBuilder(
            builder: (context, setState) => SizedBox(
              width: 1280,
              height: 900,
              child: open
                  ? ApiImportDialog(
                      controller: controller,
                      filePicker: filePicker,
                      fileDrops:
                          fileDrops ?? const Stream<List<String>>.empty(),
                      fileDragActive:
                          fileDragActive ?? const Stream<bool>.empty(),
                      onClose: () {
                        open = false;
                        setState(() {});
                        onClosed?.call();
                      },
                    )
                  : const SizedBox.shrink(),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
}

Future<void> _selectFormat(WidgetTester tester, String option) async {
  await tester.tap(find.byKey(const ValueKey('api-import-format')));
  await tester.pump();
  await tester.tap(find.byKey(ValueKey('api-import-format-option-$option')));
  await tester.pump();
}

void main() {
  testWidgets(
    'format dropdown defaults to Auto-detect and lists every format',
    (tester) async {
      final controller = await _controller();
      await _pumpDialog(tester, controller);

      expect(find.byKey(const ValueKey('api-import-dialog')), findsOneWidget);
      expect(
        tester
            .widget<Text>(find.byKey(const ValueKey('api-import-format-label')))
            .data,
        'Auto-detect',
      );

      await tester.tap(find.byKey(const ValueKey('api-import-format')));
      await tester.pump();
      for (final name in [
        'auto',
        'postman',
        'openapi',
        'httpFile',
        'insomnia',
        'curl',
        'har',
        'bruno',
        'requestly',
      ]) {
        expect(
          find.byKey(ValueKey('api-import-format-option-$name')),
          findsOneWidget,
        );
      }
      expect(
        find.text('Requestly API Client .requestly.json export'),
        findsOneWidget,
      );
      await tester.tap(
        find.byKey(const ValueKey('api-import-format-option-postman')),
      );
      await tester.pump();
      expect(
        tester
            .widget<Text>(find.byKey(const ValueKey('api-import-format-label')))
            .data,
        'Postman collection',
      );
      expect(
        find.byKey(const ValueKey('api-import-format-options')),
        findsNothing,
      );
    },
  );

  testWidgets(
    'auto-detect imports pasted OpenAPI YAML and creates an environment',
    (tester) async {
      final controller = await _controller();
      var closed = 0;
      await _pumpDialog(tester, controller, onClosed: () => closed++);

      await tester.enterText(
        find.byKey(const ValueKey('api-import-source')),
        _openApiYaml,
      );
      await tester.tap(find.byKey(const ValueKey('api-import-submit')));
      await tester.idle();
      await tester.pump();
      await tester.pump();

      expect(closed, 1);
      expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
      expect(controller.collections, hasLength(1));
      expect(
        controller.collections.single.name,
        'SadaHisab POS - APIs for the AI tools',
      );
      expect(controller.collections.single.requests.single.name, 'Health');
      expect(controller.environments, hasLength(1));
      expect(
        controller.environments.single.name,
        'SadaHisab POS - APIs for the AI tools',
      );
      expect(controller.environments.single.variables.single.key, 'baseUrl');
      expect(
        controller.environments.single.variables.single.value,
        'http://localhost:5000/api',
      );
      expect(controller.globals.variables, isEmpty);
      expect(controller.activeEnvironmentId, controller.environments.single.id);
    },
  );

  testWidgets('Choose file reads the selected file and imports it', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-import-pick');
    addTearDown(() {
      if (temp.existsSync()) temp.deleteSync(recursive: true);
    });
    final file = File('${temp.path}/ai-tools.openapi.yaml')
      ..writeAsStringSync(_openApiYaml);
    final controller = await _controller();
    var closed = 0;
    await _pumpDialog(
      tester,
      controller,
      filePicker: () async => file.path,
      onClosed: () => closed++,
    );

    expect(
      find.byKey(const ValueKey('api-import-choose-file')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('api-import-choose-file')));
    await tester.idle();
    await tester.pump();
    await tester.pump();

    expect(closed, 1);
    expect(controller.collections, hasLength(1));
    expect(
      controller.collections.single.requests.single.spec.url,
      '{{baseUrl}}/health',
    );
    expect(controller.environments, hasLength(1));
  });

  testWidgets('cancelling Choose file leaves the dialog open', (tester) async {
    final controller = await _controller();
    await _pumpDialog(tester, controller, filePicker: () async => null);

    await tester.tap(find.byKey(const ValueKey('api-import-choose-file')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-import-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-import-error')), findsNothing);
    expect(controller.collections, isEmpty);
  });

  testWidgets(
    'choosing a YAML OpenAPI file while Postman is selected explains the mismatch',
    (tester) async {
      final temp = Directory.systemTemp.createTempSync('htk-import-mismatch');
      addTearDown(() {
        if (temp.existsSync()) temp.deleteSync(recursive: true);
      });
      final file = File('${temp.path}/ai-tools.openapi.yaml')
        ..writeAsStringSync(_openApiYaml);
      final controller = await _controller();
      await _pumpDialog(tester, controller, filePicker: () async => file.path);

      await _selectFormat(tester, 'postman');
      await tester.tap(find.byKey(const ValueKey('api-import-choose-file')));
      await tester.idle();
      await tester.pump();
      await tester.pump();

      expect(find.byKey(const ValueKey('api-import-dialog')), findsOneWidget);
      expect(controller.collections, isEmpty);
      final error = tester
          .widget<Text>(find.byKey(const ValueKey('api-import-error')))
          .data!;
      expect(error, contains('Format mismatch'));
      expect(error, contains('Postman collection was selected'));
      expect(error, contains('OpenAPI 3 (JSON/YAML)'));
      expect(
        tester
            .widget<HtkTextField>(
              find.byKey(const ValueKey('api-import-source')),
            )
            .controller
            .text,
        file.path,
      );

      // Switching to Auto-detect clears the error and the same source imports.
      await _selectFormat(tester, 'auto');
      expect(find.byKey(const ValueKey('api-import-error')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('api-import-submit')));
      await tester.idle();
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
      expect(controller.collections, hasLength(1));
    },
  );

  testWidgets(
    'dropping an OpenAPI file while Postman is selected highlights and explains the mismatch',
    (tester) async {
      final temp = Directory.systemTemp.createTempSync('htk-import-drop');
      addTearDown(() {
        if (temp.existsSync()) temp.deleteSync(recursive: true);
      });
      final file = File('${temp.path}/ai-tools.openapi.yaml')
        ..writeAsStringSync(_openApiYaml);
      final drops = StreamController<List<String>>.broadcast();
      final drag = StreamController<bool>.broadcast();
      addTearDown(drops.close);
      addTearDown(drag.close);
      final controller = await _controller();
      await _pumpDialog(
        tester,
        controller,
        fileDrops: drops.stream,
        fileDragActive: drag.stream,
      );

      await _selectFormat(tester, 'postman');
      drag.add(true);
      await tester.idle();
      await tester.pump();
      expect(
        find.text('Drop the file to import it as Postman collection.'),
        findsOneWidget,
      );

      drops.add([file.path]);
      await tester.idle();
      await tester.pump();
      await tester.pump();

      expect(find.byKey(const ValueKey('api-import-dialog')), findsOneWidget);
      expect(controller.collections, isEmpty);
      expect(
        find.text('Drag and drop a file anywhere in this window.'),
        findsOneWidget,
      );
      final error = tester
          .widget<Text>(find.byKey(const ValueKey('api-import-error')))
          .data!;
      expect(error, contains('Format mismatch'));
      expect(error, contains('Postman collection was selected'));
      expect(error, contains('OpenAPI 3 (JSON/YAML)'));
    },
  );

  testWidgets('dropping a file with Auto-detect imports it immediately', (
    tester,
  ) async {
    final temp = Directory.systemTemp.createTempSync('htk-import-drop-auto');
    addTearDown(() {
      if (temp.existsSync()) temp.deleteSync(recursive: true);
    });
    final file = File('${temp.path}/ai-tools.openapi.yaml')
      ..writeAsStringSync(_openApiYaml);
    final drops = StreamController<List<String>>.broadcast();
    final drag = StreamController<bool>.broadcast();
    addTearDown(drops.close);
    addTearDown(drag.close);
    final controller = await _controller();
    var closed = 0;
    await _pumpDialog(
      tester,
      controller,
      fileDrops: drops.stream,
      fileDragActive: drag.stream,
      onClosed: () => closed++,
    );

    drag.add(true);
    await tester.idle();
    await tester.pump();
    expect(
      find.text('Drop the file to import it as Auto-detect.'),
      findsOneWidget,
    );
    drops.add(['C:\\tmp\\ignored.txt', file.path]);
    await tester.idle();
    await tester.pump();
    await tester.pump();

    expect(closed, 1);
    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
    expect(controller.collections, hasLength(1));
    expect(controller.environments, hasLength(1));
  });

  testWidgets('undetectable auto content explains how to choose a format', (
    tester,
  ) async {
    final controller = await _controller();
    await _pumpDialog(tester, controller);
    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      'not a known import\nformat at all',
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-import-dialog')), findsOneWidget);
    final error = tester
        .widget<Text>(find.byKey(const ValueKey('api-import-error')))
        .data!;
    expect(error, contains('Could not detect the import format'));
    expect(error, contains('Format list'));
  });

  testWidgets('empty input and missing files show inline errors', (
    tester,
  ) async {
    final controller = await _controller();
    await _pumpDialog(tester, controller);
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    expect(
      tester.widget<Text>(find.byKey(const ValueKey('api-import-error'))).data,
      contains('Paste a document'),
    );

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      r'C:\missing\openapi.yaml',
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    await tester.pump();
    expect(
      tester.widget<Text>(find.byKey(const ValueKey('api-import-error'))).data,
      contains('File not found'),
    );
  });

  testWidgets('explicit OpenAPI format rejects a JSON Postman document', (
    tester,
  ) async {
    final controller = await _controller();
    await _pumpDialog(tester, controller);
    await _selectFormat(tester, 'openapi');
    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      '{"info":{"name":"Pets","schema":"https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},"item":[]}',
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-import-dialog')), findsOneWidget);
    final error = tester
        .widget<Text>(find.byKey(const ValueKey('api-import-error')))
        .data!;
    expect(error, contains('Format mismatch'));
    expect(error, contains('OpenAPI 3 (JSON/YAML) was selected'));
    expect(error, contains('Postman collection'));
  });

  testWidgets('format dropdown labels cURL, HAR and Bruno choices', (
    tester,
  ) async {
    final controller = await _controller();
    await _pumpDialog(tester, controller);

    for (final (name, label) in [
      ('curl', 'cURL command'),
      ('har', 'HAR 1.2 export'),
      ('bruno', 'Bruno request'),
      ('requestly', 'Requestly export'),
    ]) {
      await _selectFormat(tester, name);
      expect(
        tester
            .widget<Text>(find.byKey(const ValueKey('api-import-format-label')))
            .data,
        label,
      );
    }
  });

  testWidgets('auto-detect imports a single-line cURL command', (tester) async {
    final controller = await _controller();
    var closed = 0;
    await _pumpDialog(tester, controller, onClosed: () => closed++);

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      "curl -X POST https://api.test/payments -H 'Content-Type: application/json' -d '{\"amount\": 10}'",
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.idle();
    await tester.pump();
    await tester.pump();

    expect(closed, 1);
    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
    expect(controller.collections, hasLength(1));
    expect(controller.collections.single.requests, hasLength(1));
    final request = controller.collections.single.requests.single;
    expect(request.spec.method, 'POST');
    expect(request.spec.url, 'https://api.test/payments');
  });

  testWidgets('selecting cURL format imports with a collection name', (
    tester,
  ) async {
    final controller = await _controller();
    var closed = 0;
    await _pumpDialog(tester, controller, onClosed: () => closed++);
    await _selectFormat(tester, 'curl');

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      'curl https://api.test/ping',
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-import-name')),
      'Ping collection',
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.idle();
    await tester.pump();
    await tester.pump();

    expect(closed, 1);
    expect(controller.collections.single.name, 'Ping collection');
    expect(
      controller.collections.single.requests.single.spec.url,
      'https://api.test/ping',
    );
  });

  testWidgets('auto-detect imports a HAR export', (tester) async {
    final controller = await _controller();
    var closed = 0;
    await _pumpDialog(tester, controller, onClosed: () => closed++);

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      _harDocument,
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.idle();
    await tester.pump();
    await tester.pump();

    expect(closed, 1);
    expect(controller.collections, hasLength(1));
    final request = controller.collections.single.requests.single;
    expect(request.spec.method, 'GET');
    expect(request.spec.url, 'https://api.test/ping');
  });

  testWidgets('auto-detect imports a Bruno .bru request', (tester) async {
    final controller = await _controller();
    var closed = 0;
    await _pumpDialog(tester, controller, onClosed: () => closed++);

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      _brunoDocument,
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.idle();
    await tester.pump();
    await tester.pump();

    expect(closed, 1);
    expect(controller.collections, hasLength(1));
    final request = controller.collections.single.requests.single;
    expect(request.spec.method, 'GET');
    expect(request.spec.url, 'https://api.test/ping');
  });

  testWidgets('auto-detect imports a Requestly export', (tester) async {
    final controller = await _controller();
    var closed = 0;
    await _pumpDialog(tester, controller, onClosed: () => closed++);

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      _requestlyDocument,
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.idle();
    await tester.pump();
    await tester.pump();

    expect(closed, 1);
    expect(find.byKey(const ValueKey('api-import-dialog')), findsNothing);
    expect(controller.collections, hasLength(1));
    final collection = controller.collections.single;
    expect(collection.name, 'Payments');
    expect(collection.requests.single.name, 'Create payment');
    expect(collection.requests.single.spec.method, 'POST');
    expect(collection.requests.single.spec.url, 'https://api.test/payments');
    expect(collection.requests.single.spec.body.mode, ApiBodyMode.json);
  });

  testWidgets('selecting Requestly format imports with a collection name', (
    tester,
  ) async {
    final controller = await _controller();
    var closed = 0;
    await _pumpDialog(tester, controller, onClosed: () => closed++);
    await _selectFormat(tester, 'requestly');

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      _requestlyDocument,
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-import-name')),
      'Renamed Requestly',
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.idle();
    await tester.pump();
    await tester.pump();

    expect(closed, 1);
    expect(controller.collections.single.name, 'Renamed Requestly');
  });

  testWidgets('selecting HAR for a cURL command reports the new labels', (
    tester,
  ) async {
    final controller = await _controller();
    await _pumpDialog(tester, controller);
    await _selectFormat(tester, 'har');

    await tester.enterText(
      find.byKey(const ValueKey('api-import-source')),
      'curl https://api.test/ping',
    );
    await tester.tap(find.byKey(const ValueKey('api-import-submit')));
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const ValueKey('api-import-dialog')), findsOneWidget);
    final error = tester
        .widget<Text>(find.byKey(const ValueKey('api-import-error')))
        .data!;
    expect(error, contains('Format mismatch'));
    expect(error, contains('HAR 1.2 export was selected'));
    expect(error, contains('cURL command'));
  });
}
