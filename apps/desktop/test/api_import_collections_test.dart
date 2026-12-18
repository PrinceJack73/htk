import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

class _FakeApiClient implements CaptureClient {
  final List<proto.ApiCollectionDocument> saved = [];

  @override
  Future<proto.ApiCollectionDocument> saveApiCollection(
    proto.ApiCollectionDocument document,
  ) async {
    saved.add(document);
    return proto.ApiCollectionDocument(
      id: 'col_saved_${saved.length}',
      name: document.name,
      document: document.document,
      updatedAtUnixMs: Int64(10),
    );
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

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

const String _openCollectionYaml = '''
opencollection: 1.0.0
info:
  name: List pets
  type: http
http:
  method: GET
  url: https://api.test/pets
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
      "data": {"variables": {"baseUrl": {"syncValue": "https://api.test"}}}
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

bool _hasOfflineWarning(List<String> warnings) =>
    warnings.any((warning) => warning.startsWith('Offline: the imported'));

void main() {
  test('importCurl imports a pasted command offline and selects it', () async {
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);

    final warnings = await controller.importCurl(
      "curl -X POST https://api.test/payments -H 'Content-Type: application/json' -d '{\"amount\": 10}'",
    );

    expect(_hasOfflineWarning(warnings), isTrue);
    expect(controller.importWarnings, warnings);
    expect(controller.collections, hasLength(1));
    final collection = controller.collections.single;
    expect(controller.selectedCollectionId, collection.id);
    expect(collection.requests, hasLength(1));
    final request = collection.requests.single;
    expect(request.spec.method, 'POST');
    expect(request.spec.url, 'https://api.test/payments');
  });

  test(
    'importCurl reads a shell file and derives its collection name',
    () async {
      final temp = Directory.systemTemp.createTempSync('htk-curl-import-');
      addTearDown(() => temp.deleteSync(recursive: true));
      final file = File('${temp.path}${Platform.pathSeparator}payments.sh')
        ..writeAsStringSync('''
curl https://api.test/ping
curl -X DELETE https://api.test/payments/1
''');
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);

      final warnings = await controller.importCurl(file.path);

      expect(_hasOfflineWarning(warnings), isTrue);
      expect(controller.collections, hasLength(1));
      final collection = controller.collections.single;
      expect(collection.name, 'payments');
      expect(collection.requests, hasLength(2));
      expect(collection.requests.first.spec.url, 'https://api.test/ping');
      expect(collection.requests.last.spec.method, 'DELETE');
    },
  );

  test('importHarCollection imports pasted HAR with a name override', () async {
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);

    final warnings = await controller.importHarCollection(
      _harDocument,
      name: 'Captured traffic',
    );

    expect(_hasOfflineWarning(warnings), isTrue);
    expect(controller.collections, hasLength(1));
    final collection = controller.collections.single;
    expect(collection.name, 'Captured traffic');
    expect(controller.selectedCollectionId, collection.id);
    expect(collection.requests, hasLength(1));
    expect(collection.requests.single.spec.url, 'https://api.test/ping');
    expect(collection.requests.single.spec.method, 'GET');
  });

  test('importHarCollection reads a .har file and derives its name', () async {
    final temp = Directory.systemTemp.createTempSync('htk-har-import-');
    addTearDown(() => temp.deleteSync(recursive: true));
    final file = File('${temp.path}${Platform.pathSeparator}checkout.har')
      ..writeAsStringSync(_harDocument);
    final client = _FakeApiClient();
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);

    final warnings = await controller.importHarCollection(file.path);

    expect(_hasOfflineWarning(warnings), isFalse);
    expect(controller.collections, hasLength(1));
    final collection = controller.collections.single;
    expect(collection.name, 'checkout');
    expect(controller.selectedCollectionId, collection.id);
    expect(client.saved, hasLength(1));
    final document = jsonDecode(client.saved.single.document) as Map;
    expect(document['name'], 'checkout');
    expect((document['items'] as List), hasLength(1));
  });

  test('importBruno reads a .bru file and saves when connected', () async {
    final temp = Directory.systemTemp.createTempSync('htk-bruno-import-');
    addTearDown(() => temp.deleteSync(recursive: true));
    final file = File('${temp.path}${Platform.pathSeparator}get-user.bru')
      ..writeAsStringSync(_brunoDocument);
    final client = _FakeApiClient();
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);

    final warnings = await controller.importBruno(
      file.path,
      name: 'Bruno override',
    );

    expect(_hasOfflineWarning(warnings), isFalse);
    expect(controller.collections, hasLength(1));
    final collection = controller.collections.single;
    expect(collection.name, 'Bruno override');
    expect(controller.selectedCollectionId, collection.id);
    expect(collection.requests, hasLength(1));
    expect(collection.requests.single.spec.url, 'https://api.test/ping');
    expect(client.saved, hasLength(1));
    final document = jsonDecode(client.saved.single.document) as Map;
    expect(document['name'], 'Bruno override');
  });

  test(
    'importBruno imports OpenCollection YAML and derives its name',
    () async {
      final temp = Directory.systemTemp.createTempSync('htk-bruno-yaml-');
      addTearDown(() => temp.deleteSync(recursive: true));
      final file = File('${temp.path}${Platform.pathSeparator}pets.yml')
        ..writeAsStringSync(_openCollectionYaml);
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);

      final warnings = await controller.importBruno(file.path);

      expect(_hasOfflineWarning(warnings), isTrue);
      expect(controller.collections, hasLength(1));
      final collection = controller.collections.single;
      expect(collection.name, 'pets');
      expect(collection.requests, hasLength(1));
      expect(collection.requests.single.spec.url, 'https://api.test/pets');
    },
  );

  test(
    'importRequestly imports offline and selects the first collection',
    () async {
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);

      final warnings = await controller.importRequestly(_requestlyDocument);

      expect(_hasOfflineWarning(warnings), isTrue);
      expect(controller.importWarnings, warnings);
      expect(controller.collections, hasLength(1));
      final collection = controller.collections.single;
      expect(collection.name, 'Payments');
      expect(collection.variables.single.key, 'baseUrl');
      expect(controller.selectedCollectionId, collection.id);
      expect(collection.requests.single.spec.method, 'POST');
      expect(collection.requests.single.spec.url, 'https://api.test/payments');
      expect(collection.requests.single.spec.body.mode, ApiBodyMode.json);
    },
  );

  test('importRequestly appends multiple collections and saves each when connected', () async {
    const document = '''
{
  "meta": {"version": 1},
  "records": [
    {"id": "c1", "name": "First", "type": "collection", "parentId": null, "deleted": false, "data": {}},
    {"id": "c2", "name": "Second", "type": "collection", "parentId": null, "deleted": false, "data": {}},
    {"id": "r1", "name": "One", "type": "api", "parentId": "c1", "deleted": false,
      "data": {"type": "http", "request": {"url": "https://api.test/one", "method": "GET", "headers": [], "queryParams": []}}},
    {"id": "r2", "name": "Two", "type": "api", "parentId": "c2", "deleted": false,
      "data": {"type": "http", "request": {"url": "https://api.test/two", "method": "GET", "headers": [], "queryParams": []}}}
  ]
}
''';
    final client = _FakeApiClient();
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);

    final warnings = await controller.importRequestly(
      document,
      name: 'Override',
    );

    expect(_hasOfflineWarning(warnings), isFalse);
    expect(
      warnings.any(
        (w) =>
            w.contains('applied only to the first of 2 imported collections'),
      ),
      isTrue,
    );
    expect(controller.collections, hasLength(2));
    expect(controller.collections.map((c) => c.name), ['Override', 'Second']);
    expect(controller.selectedCollectionId, controller.collections.first.id);
    expect(controller.selectedRequestId, isNull);
    expect(controller.selectedFolderId, isNull);
    expect(client.saved, hasLength(2));
    final documents = [
      for (final saved in client.saved) jsonDecode(saved.document) as Map,
    ];
    expect(documents.map((d) => d['name']), ['Override', 'Second']);
    expect((documents[0]['items'] as List), hasLength(1));
    expect((documents[1]['items'] as List), hasLength(1));
  });

  test(
    'importRequestly reads a file path and applies a single name override',
    () async {
      final temp = Directory.systemTemp.createTempSync('htk-requestly-import-');
      addTearDown(() => temp.deleteSync(recursive: true));
      final file = File(
        '${temp.path}${Platform.pathSeparator}export.requestly.json',
      )..writeAsStringSync(_requestlyDocument);
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);

      final warnings = await controller.importRequestly(
        file.path,
        name: 'Requestly renamed',
      );

      expect(_hasOfflineWarning(warnings), isTrue);
      expect(warnings.any((w) => w.contains('Collection name')), isFalse);
      expect(controller.collections.single.name, 'Requestly renamed');
    },
  );

  test(
    'new collection importers reject empty input and missing paths',
    () async {
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);
      final missing = '${Directory.systemTemp.path}/htk-missing-import';

      await expectLater(controller.importCurl('   '), throwsFormatException);
      await expectLater(
        controller.importCurl('$missing/shell.sh'),
        throwsFormatException,
      );
      await expectLater(
        controller.importHarCollection(''),
        throwsFormatException,
      );
      await expectLater(
        controller.importHarCollection('$missing/export.har'),
        throwsFormatException,
      );
      await expectLater(controller.importBruno('\n'), throwsFormatException);
      await expectLater(
        controller.importBruno('$missing/request.bru'),
        throwsFormatException,
      );
      await expectLater(
        controller.importRequestly('   '),
        throwsFormatException,
      );
      await expectLater(
        controller.importRequestly('$missing/export.requestly.json'),
        throwsFormatException,
      );
      await expectLater(
        controller.importRequestly('{"not":"requestly"}'),
        throwsFormatException,
      );
    },
  );
}
