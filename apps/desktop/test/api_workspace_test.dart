import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_history.dart' as history;
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;
import 'package:htk_desktop/src/share/team_bundle.dart';

class _FakeApiClient implements CaptureClient {
  _FakeApiClient({List<ApiCollection>? collections}) {
    if (collections != null) {
      documents = [
        for (final collection in collections)
          proto.ApiCollectionDocument(
            id: collection.id,
            name: collection.name,
            document: collection.toJsonString(),
          ),
      ];
    }
  }

  List<proto.ApiCollectionDocument> documents = [];
  final List<proto.ApiCollectionDocument> saved = [];
  final List<int> historyOffsets = [];
  String? deleted;
  String? lastSendDocument;
  bool clearedHistory = false;

  List<proto.ApiHistoryEntry> historyEntries = [];
  proto.ApiSendResponse sendResult = proto.ApiSendResponse(
    status: 200,
    body: [1, 2, 3],
  );

  @override
  Future<List<proto.ApiCollectionDocument>> listApiCollections() async =>
      documents;

  @override
  Future<proto.ApiCollectionDocument> saveApiCollection(
    proto.ApiCollectionDocument document,
  ) async {
    saved.add(document);
    final index = documents.indexWhere((item) => item.id == document.id);
    if (document.id.isNotEmpty && index < 0) {
      // Match the daemon: a non-empty unknown id is NOT_FOUND.
      throw StateError('unknown collection ${document.id}');
    }
    final id = document.id.isEmpty
        ? 'col_server_${documents.length + 1}'
        : document.id;
    final savedDocument = proto.ApiCollectionDocument(
      id: id,
      name: document.name,
      document: document.document,
      updatedAtUnixMs: Int64(10),
    );
    if (index < 0) {
      documents.add(savedDocument);
    } else {
      documents[index] = savedDocument;
    }
    return savedDocument;
  }

  @override
  Future<void> deleteApiCollection(String id) async {
    deleted = id;
    documents = documents.where((item) => item.id != id).toList();
  }

  @override
  Future<proto.ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async {
    historyOffsets.add(offset);
    final page = historyEntries.skip(offset).take(limit).toList();
    return proto.ApiHistoryResponse(
      entries: page,
      total: historyEntries.length,
    );
  }

  @override
  Future<void> clearApiHistory() async {
    clearedHistory = true;
    historyEntries = [];
  }

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    lastSendDocument = document;
    return sendResult;
  }

  @override
  Future<proto.PairingOffer> beginPairing({
    String deviceName = '',
    String deviceKind = '',
  }) async => proto.PairingOffer(
    pairingId: 'pair_test',
    code: '123456',
    host: '127.0.0.1',
    port: 8091,
  );

  @override
  Future<List<proto.PairedDevice>> listDevices() async => const [];

  @override
  Future<void> revokeDevice(String deviceId) async {}

  @override
  Future<proto.RemoteStatus> getRemoteStatus() async =>
      proto.RemoteStatus(listen: '0.0.0.0:8091');

  @override
  Future<proto.RemoteStatus> setRemoteAccess({
    required bool enabled,
    String listen = '0.0.0.0:8091',
  }) async => proto.RemoteStatus(enabled: enabled, listen: listen);

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

ApiCollection _collection({int requests = 1}) => ApiCollection(
  id: 'col_1',
  name: 'Payments',
  items: [
    for (var i = 0; i < requests; i++)
      ApiRequest(
        id: 'req_$i',
        name: 'Request $i',
        spec: ApiRequestSpec(method: 'GET', url: 'https://api.test/v1/$i'),
      ),
  ],
);

void main() {
  test(
    'creating a collection sends an empty id and adopts the server id',
    () async {
      final client = _FakeApiClient();
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);
      controller.setClient(client, connected: true);
      await controller.loadCollections();

      final created = await controller.createCollection('New one');

      expect(client.saved, hasLength(1));
      expect(client.saved.single.id, isEmpty);
      expect(created.id, startsWith('col_server_'));
      expect(controller.collections.single.id, created.id);
      expect(controller.selectedCollectionId, created.id);
      expect(controller.collectionsError, isNull);
    },
  );

  test('loads collections from the daemon document', () async {
    final client = _FakeApiClient(collections: [_collection()]);
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);

    await controller.loadCollections();

    expect(controller.collections.single.name, 'Payments');
    expect(controller.selectedCollectionId, 'col_1');
    expect(controller.collectionsError, isNull);
  });

  test('renames and deletes a collection through the daemon', () async {
    final client = _FakeApiClient(collections: [_collection()]);
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);
    await controller.loadCollections();

    final collection = controller.collections.single;
    await controller.renameCollection(collection, 'Renamed');
    expect(collection.name, 'Renamed');
    expect(client.saved.single.name, 'Renamed');
    expect(jsonDecode(client.saved.single.document)['name'], 'Renamed');

    await controller.deleteCollection(collection);
    expect(client.deleted, 'col_1');
    expect(controller.collections, isEmpty);
    expect(controller.selectedCollectionId, isNull);
  });

  test('saves a request draft into the collection document', () async {
    final client = _FakeApiClient(collections: [_collection()]);
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);
    await controller.loadCollections();
    controller.selectCollection(controller.collections.single);

    final collection = controller.collections.single;
    final draft = collection.requests.single.copy();
    draft.spec.method = 'POST';
    draft.spec.body = ApiBody(mode: ApiBodyMode.json, text: '{"a":1}');
    controller.updateDraft(draft);
    expect(controller.isRequestDirty(draft), isTrue);

    await controller.saveRequest(draft);
    expect(controller.isRequestDirty(draft), isFalse);
    final document = jsonDecode(client.saved.last.document) as Map;
    final request = (document['items'] as List).single as Map;
    expect(request['method'], 'POST');
    expect(request['body']['mode'], 'json');
  });

  test(
    'send uses the exact RequestSpec contract and stores a response',
    () async {
      final client = _FakeApiClient(collections: [_collection()]);
      client.sendResult = proto.ApiSendResponse(
        status: 201,
        headers: [
          proto.Header(name: 'content-type', value: 'application/json'),
        ],
        trailers: [proto.Header(name: 'grpc-status', value: '0')],
        body: utf8.encode('{"ok":true}'),
        durationMs: Int64(12),
        finalUrl: 'https://api.test/v1/0',
        redirectCount: 1,
        protocol: 'h2',
      );
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);
      controller.setClient(client, connected: true);
      await controller.loadCollections();
      final collection = controller.collections.single;
      controller.selectCollection(collection);

      final request = collection.requests.single.copy();
      request.spec.headers = [ApiKeyValue(key: 'Accept', value: '*/*')];
      request.params = [ApiKeyValue(key: 'q', value: 'x')];
      controller.updateDraft(request);

      await controller.send(request, collection);

      final sent = jsonDecode(client.lastSendDocument!) as Map;
      expect(sent['method'], 'GET');
      expect(sent['url'], 'https://api.test/v1/0?q=x');
      expect(sent['headers'], [
        {'name': 'Accept', 'value': '*/*'},
      ]);
      expect(sent['body'], {'mode': 'none', 'text': '', 'base64': ''});
      expect(sent['settings']['timeout_ms'], 30000);

      expect(controller.response!.status, 201);
      expect(controller.response!.protocol, 'h2');
      expect(
        controller.response!.headerValue('Content-Type'),
        'application/json',
      );
      expect(controller.response!.trailers.single.key, 'grpc-status');
      expect(utf8.decode(controller.response!.body), '{"ok":true}');
      expect(controller.sendError, isNull);
    },
  );

  test('history pages by offset and dedupes appends', () async {
    final client = _FakeApiClient(collections: [_collection()]);
    client.historyEntries = [
      for (var i = 0; i < 3; i++)
        proto.ApiHistoryEntry(
          id: 'h$i',
          method: 'GET',
          url: 'https://api.test/h$i',
          status: 200,
          durationMs: Int64(i),
          startedAtUnixMs: Int64(1000 + i),
          requestDocument: jsonEncode({
            'method': 'GET',
            'url': 'https://api.test/h$i',
          }),
        ),
    ];
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);

    await controller.loadHistory(limit: 2);
    expect(controller.history.map((entry) => entry.id), ['h0', 'h1']);
    expect(controller.historyTotal, 3);
    expect(client.historyOffsets, [0]);

    await controller.loadHistory(append: true, limit: 2);
    expect(controller.history.map((entry) => entry.id), ['h0', 'h1', 'h2']);
    expect(client.historyOffsets, [0, 2]);

    await controller.clearHistory();
    expect(client.clearedHistory, isTrue);
    expect(controller.history, isEmpty);
    expect(controller.historyTotal, 0);
  });

  test('history entry reopens as a request draft', () {
    final entry = history.ApiHistoryEntry(
      id: 'h1',
      method: 'POST',
      url: 'https://api.test/v1',
      status: 200,
      durationMs: 4,
      startedAtUnixMs: 1,
      requestDocument: jsonEncode({
        'method': 'POST',
        'url': 'https://api.test/v1?x=1',
        'headers': [
          {'name': 'Accept', 'value': '*/*'},
        ],
        'body': {'mode': 'raw', 'text': 'hello'},
        'settings': {'timeout_ms': 1000},
      }),
    );
    final request = entry.toRequest();
    expect(request, isNotNull);
    expect(request!.spec.method, 'POST');
    expect(request.params.single.key, 'x');
    expect(request.spec.body.text, 'hello');
    expect(request.spec.settings.timeoutMs, 1000);
    expect(entry.label, '/v1');
  });

  test(
    'imports .http requests from a path and derives the collection name',
    () async {
      final temp = Directory.systemTemp.createTempSync('htk-http-import-');
      addTearDown(() => temp.deleteSync(recursive: true));
      final file = File('${temp.path}${Platform.pathSeparator}payments.http')
        ..writeAsStringSync('''
@base = https://api.test

### List payments
GET {{base}}/payments

### Create payment
POST {{base}}/payments
Content-Type: application/json

{"amount": 10}
''');

      final client = _FakeApiClient();
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);
      controller.setClient(client, connected: true);
      await controller.loadCollections();

      final warnings = await controller.importHttpRequests(file.path);

      expect(warnings, isEmpty);
      expect(controller.collections.single.name, 'payments');
      expect(controller.collections.single.requests.length, 2);
      expect(
        controller.collections.single.requests.first.spec.url,
        'https://api.test/payments',
      );
      expect(
        controller.collections.single.requests.last.spec.body.mode,
        ApiBodyMode.json,
      );
      expect(client.saved, hasLength(1));
      final document = jsonDecode(client.saved.single.document) as Map;
      expect(document['name'], 'payments');
      expect((document['items'] as List).length, 2);
    },
  );

  test(
    'imports an Insomnia export from a path and saves the collection',
    () async {
      final temp = Directory.systemTemp.createTempSync('htk-insomnia-import-');
      addTearDown(() => temp.deleteSync(recursive: true));
      final file = File('${temp.path}${Platform.pathSeparator}insomnia.json')
        ..writeAsStringSync(
          jsonEncode({
            '_type': 'export',
            '__export_format': 4,
            'resources': [
              {'_id': 'wrk_1', '_type': 'workspace', 'name': 'Insomnia API'},
              {
                '_id': 'env_1',
                '_type': 'environment',
                'parentId': 'wrk_1',
                'name': 'Base Environment',
                'data': {'base_url': 'https://api.test'},
              },
              {
                '_id': 'req_1',
                '_type': 'request',
                'parentId': 'wrk_1',
                'name': 'Ping',
                'method': 'GET',
                'url': '{{ _.base_url }}/ping',
              },
            ],
          }),
        );

      final client = _FakeApiClient();
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);
      controller.setClient(client, connected: true);
      await controller.loadCollections();

      final warnings = await controller.importInsomnia(file.path);

      expect(warnings, isEmpty);
      expect(controller.collections.single.name, 'Insomnia API');
      expect(controller.collections.single.variables.single.key, 'base_url');
      expect(
        controller.collections.single.requests.single.spec.url,
        '{{base_url}}/ping',
      );
      expect(client.saved, hasLength(1));
      final document = jsonDecode(client.saved.single.document) as Map;
      expect(document['name'], 'Insomnia API');
      expect((document['items'] as List).single['name'], 'Ping');
    },
  );

  test(
    'imports a team bundle, renames id collisions and keeps comments',
    () async {
      final client = _FakeApiClient(collections: [_collection()]);
      final controller = ApiWorkspaceController();
      addTearDown(controller.dispose);
      controller.setClient(client, connected: true);
      await controller.loadCollections();

      final incoming = ApiCollection(
        id: 'col_1',
        name: 'Team payments',
        items: [
          ApiRequest(
            id: 'req_team',
            name: 'Retry a payment',
            spec: ApiRequestSpec(
              method: 'POST',
              url: 'https://api.test/v1/payments/1/retry',
            ),
            comments: [
              ApiComment(
                id: 'cmt_team',
                author: 'Grace',
                text: 'Use the shared sandbox key.',
                createdAt: DateTime.utc(2026, 12, 2, 9),
              ),
            ],
          ),
        ],
      ).toJson();
      final shared = ApiCollection(id: 'col_2', name: 'Shared').toJson();
      final payload = TeamBundlePayload.fromJson({
        'format': teamBundleFormatId,
        'version': teamBundleVersion,
        'created_at': DateTime.utc(2026, 12, 4).toIso8601String(),
        'app_version': '0.10.9',
        'collections': [incoming, shared, <String, dynamic>{}],
      });

      final summary = await controller.importTeamBundle(payload);

      expect(summary.added, 2);
      expect(summary.renamed, 1);
      expect(summary.collectionNames, ['Team payments', 'Shared']);
      expect(
        summary.warnings,
        contains('Skipped a collection document without a name or items.'),
      );
      expect(controller.collections, hasLength(3));
      expect(
        controller.collections.firstWhere((item) => item.id == 'col_1').name,
        'Payments',
      );

      final imported = controller.collections.firstWhere(
        (item) => item.name == 'Team payments',
      );
      expect(imported.id, isNot('col_1'));
      expect(
        imported.requests.single.comments.single.text,
        'Use the shared sandbox key.',
      );
      expect(controller.selectedCollectionId, imported.id);

      expect(client.saved, hasLength(2));
      final saved = client.saved.firstWhere(
        (document) => document.name == 'Team payments',
      );
      final document = jsonDecode(saved.document) as Map;
      final request = (document['items'] as List).single as Map;
      final comment = (request['comments'] as List).single as Map;
      expect(comment['author'], 'Grace');
      expect(comment['text'], 'Use the shared sandbox key.');
      expect(comment['created_at'], isNotEmpty);
    },
  );

  test('history page reports whether another page exists', () {
    final page = history.ApiHistoryPage.fromProto(
      proto.ApiHistoryResponse(
        entries: [
          proto.ApiHistoryEntry(id: 'a', method: 'GET', url: 'https://a'),
          proto.ApiHistoryEntry(id: 'b', method: 'GET', url: 'https://b'),
        ],
        total: 5,
      ),
      offset: 0,
      limit: 2,
    );
    expect(page.hasMore, isTrue);
    expect(page.entries.length, 2);

    final last = history.ApiHistoryPage.fromProto(
      proto.ApiHistoryResponse(total: 2),
      offset: 2,
      limit: 2,
    );
    expect(last.hasMore, isFalse);
  });

  test('dirty state is cached and follows edits, reverts and saves', () async {
    final client = _FakeApiClient(collections: [_collection()]);
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);
    await controller.loadCollections();
    final collection = controller.collections.single;
    controller.selectCollection(collection);
    controller.selectRequest(collection.requests.single);

    final draft = controller.selectedDraft!;
    expect(controller.isRequestDirty(draft), isFalse);
    draft.spec.url = 'https://api.test/changed';
    controller.updateDraft(draft);
    expect(controller.isRequestDirty(draft), isTrue);
    // Reading through another draft copy (the collection row path) is cached
    // against stored JSON too.
    final rowDraft = controller.draftFor(collection.requests.single);
    expect(controller.isRequestDirty(rowDraft), isTrue);

    // Reverting to the stored text clears the unsaved indicator.
    draft.spec.url = 'https://api.test/v1/0';
    controller.updateDraft(draft);
    expect(controller.isRequestDirty(draft), isFalse);

    draft.spec.method = 'POST';
    controller.updateDraft(draft);
    expect(controller.isRequestDirty(draft), isTrue);
    await controller.saveRequest(draft);
    expect(controller.isRequestDirty(draft), isFalse);
    expect(controller.isRequestDirty(controller.selectedDraft!), isFalse);
  });

  test('request edits leave response and sidebar revisions quiet', () async {
    final client = _FakeApiClient(collections: [_collection()]);
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);
    await controller.loadCollections();
    final collection = controller.collections.single;
    controller.selectCollection(collection);
    controller.selectRequest(collection.requests.single);
    final draft = controller.selectedDraft!;

    final responseBefore = controller.responseRevision.value;
    final sidebarBefore = controller.sidebarRevision.value;
    draft.spec.url = 'https://api.test/v1/edited';
    controller.updateDraft(draft);
    // First edit changes dirty state, so the tree indicator updates.
    expect(controller.builderRevision.value, greaterThan(0));
    expect(controller.responseRevision.value, responseBefore);
    expect(controller.sidebarRevision.value, greaterThan(sidebarBefore));

    final sidebarAfterDirty = controller.sidebarRevision.value;
    final responseAfterEdit = controller.responseRevision.value;
    draft.spec.url = 'https://api.test/v1/edited-more';
    controller.updateDraft(draft);
    // Further edits while already dirty do not repaint the response or tree.
    expect(controller.responseRevision.value, responseAfterEdit);
    expect(controller.sidebarRevision.value, sidebarAfterDirty);
  });

  test('variable previews are cached until a preview input changes', () async {
    final client = _FakeApiClient(collections: [_collection()]);
    final controller = ApiWorkspaceController();
    addTearDown(controller.dispose);
    controller.setClient(client, connected: true);
    await controller.loadCollections();
    final collection = controller.collections.single;
    controller.selectCollection(collection);
    controller.selectRequest(collection.requests.single);
    final draft = controller.selectedDraft!;

    final first = controller.previewVariables();
    expect(identical(controller.previewVariables(), first), isTrue);
    final revision = controller.variablePreviewRevision;

    draft.spec.url = 'https://api.test/{{base}}';
    controller.updateDraft(draft);
    expect(controller.variablePreviewRevision, revision);
    expect(identical(controller.previewVariables(), first), isTrue);

    draft.variables.add(
      ApiVariable(key: 'base', value: 'https://request.test'),
    );
    controller.updateDraft(draft);
    expect(controller.variablePreviewRevision, greaterThan(revision));
    final updated = controller.previewVariables();
    expect(updated['base']?.value, 'https://request.test');
    expect(identical(controller.previewVariables(), updated), isTrue);

    final afterRequest = controller.variablePreviewRevision;
    await controller.saveGlobals(
      ApiGlobals(
        variables: [ApiVariable(key: 'base', value: 'https://global.test')],
      ),
    );
    expect(controller.variablePreviewRevision, greaterThan(afterRequest));
    expect(
      controller.previewVariables()['base']?.value,
      'https://request.test',
    );
  });
}
