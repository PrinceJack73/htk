import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_runner.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_session.dart';
import 'package:htk_desktop/src/api/api_session_store.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/api/assertions.dart';
import 'package:htk_desktop/src/auth/cookie_jar.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;
import 'package:htk_desktop/src/share/team_bundle.dart';

class _LeakTestClient implements CaptureClient {
  final List<String> sentDocuments = [];
  final List<proto.ApiCollectionDocument> savedCollections = [];
  final List<String> deletedCollections = [];
  final List<String> clearedCookies = [];

  proto.ApiSendResponse Function(String document)? onSend;
  Object? clearCookiesError;

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    sentDocuments.add(document);
    final callback = onSend;
    if (callback != null) return callback(document);
    return proto.ApiSendResponse(status: 200, body: utf8.encode('{}'));
  }

  @override
  Future<proto.ApiCollectionDocument> saveApiCollection(
    proto.ApiCollectionDocument document,
  ) async {
    savedCollections.add(document);
    return proto.ApiCollectionDocument(
      id: document.id.isEmpty ? 'col_1' : document.id,
      name: document.name,
      document: document.document,
      updatedAtUnixMs: Int64(1),
    );
  }

  @override
  Future<void> deleteApiCollection(String id) async {
    deletedCollections.add(id);
  }

  @override
  Future<void> clearApiCookies(String id) async {
    clearedCookies.add(id);
    final error = clearCookiesError;
    if (error != null) throw error;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

ApiSession _session(
  String collectionId,
  String token, {
  ApiSessionTokenKind kind = ApiSessionTokenKind.body,
  List<String> origins = const ['https://api.test'],
  DateTime? expiresAt,
}) => ApiSession(
  collectionId: collectionId,
  token: token,
  kind: kind,
  path: kind == ApiSessionTokenKind.cookie ? 'session_id' : 'data.accessToken',
  allowedOrigins: origins,
  expiresAt: expiresAt,
  createdAt: DateTime.utc(2026, 6, 1, 12),
);

ApiCollection _collection({String id = 'col_1', List<ApiRequest>? requests}) =>
    ApiCollection(
      id: id,
      name: 'Session leak test',
      auth: ApiAuth(type: ApiAuthType.session),
      items:
          requests ??
          [
            ApiRequest(
              id: 'req_1',
              name: 'Get item',
              spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
            ),
          ],
    );

void main() {
  late Directory temp;
  late MemorySecretStore secrets;
  late ApiSessionStore sessions;
  late _LeakTestClient client;
  late ApiWorkspaceController controller;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('htk-session-leak');
    secrets = MemorySecretStore();
    sessions = ApiSessionStore(
      secretStore: secrets,
      path: '${temp.path}/api-sessions.json',
    );
    client = _LeakTestClient();
    controller = ApiWorkspaceController(
      downloadDirectory: temp.path,
      teamBundleWorkFactor: 1000,
      secretStore: secrets,
      environmentStore: ApiEnvironmentStore(
        directory: '${temp.path}/api-environments',
        globalsPath: '${temp.path}/api-globals.json',
      ),
      sessionStore: sessions,
      cookieJarStore: CookieJarStore(path: '${temp.path}/cookies.json'),
    );
    controller.setClient(client, connected: true);
  });

  tearDown(() {
    controller.dispose();
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  test('session token is absent from collection JSON, saved document, Postman '
      'export, team bundle payload and session metadata', () async {
    const sentinel = 'htk-session-persist-sentinel-a1b2c3d4';
    await controller.saveCollectionSession(_session('col_1', sentinel));
    expect(await secrets.read(apiSessionSecretAccount('col_1')), sentinel);

    final metadataFile = File(sessions.path).readAsStringSync();
    expect(metadataFile, isNot(contains(sentinel)));

    final collection = _collection();
    final request = collection.requests.single;

    // The token is injected only into the outgoing wire document.
    final wire = await controller.buildSendDocument(request, collection);
    expect(
      (wire['headers'] as List).cast<Map>().any(
        (header) =>
            header['name'] == 'Authorization' &&
            header['value'] == 'Bearer $sentinel',
      ),
      isTrue,
    );
    expect(collection.toJsonString(), isNot(contains(sentinel)));
    expect(jsonEncode(request.toJson()), isNot(contains(sentinel)));

    // Simulate the daemon saving the collection document verbatim.
    await controller.saveCollection(collection);
    expect(client.savedCollections, isNotEmpty);
    final saved = client.savedCollections.last;
    expect(saved.document, isNot(contains(sentinel)));
    final daemonFile = File(
      '${temp.path}/daemon-collections/${collection.id}.json',
    )..createSync(recursive: true);
    daemonFile.writeAsStringSync(
      jsonEncode({
        'id': saved.id,
        'name': saved.name,
        'document': saved.document,
      }),
    );
    expect(daemonFile.readAsStringSync(), isNot(contains(sentinel)));

    final postmanPath = await controller.exportPostman(collection);
    expect(File(postmanPath).readAsStringSync(), isNot(contains(sentinel)));
    expect(controller.lastExportWarnings.join('\n'), isNot(contains(sentinel)));

    final envelope = await controller.buildTeamBundleEnvelope(
      passphrase: 'correct horse battery staple',
    );
    expect(envelope, isNot(contains(sentinel)));
    final payload = await decryptTeamBundleEnvelope(
      envelope,
      passphrase: 'correct horse battery staple',
    );
    expect(payload.toJsonString(), isNot(contains(sentinel)));
    expect('${payload.collections}', isNot(contains(sentinel)));

    final summary = await controller.importTeamBundle(payload);
    expect(summary.warnings.join('\n'), isNot(contains(sentinel)));
    expect(
      controller.collections.every(
        (item) => !item.toJsonString().contains(sentinel),
      ),
      isTrue,
    );
  });

  test('runner reports, assertions, extractions and errors never contain a '
      'session-injected token', () async {
    const sentinel = 'htk-session-runner-sentinel-b2c3d4e5';
    await controller.saveCollectionSession(_session('col_runner', sentinel));

    final collection = _collection(
      id: 'col_runner',
      requests: [
        ApiRequest(
          id: 'req_ok',
          name: 'Echo',
          spec: ApiRequestSpec(url: 'https://api.test/ok'),
          tests: [
            ApiAssertion(
              name: 'echo matches',
              type: ApiAssertionType.body,
              target: r'$.echo',
              operator: ApiAssertionOperator.jsonPathEquals,
              expected: sentinel,
            ),
          ],
          extract: [ApiExtraction(name: 'echoed', path: r'$.echo')],
        ),
        ApiRequest(
          id: 'req_fail',
          name: 'Fails',
          spec: ApiRequestSpec(url: 'https://api.test/fail'),
        ),
      ],
    );
    controller.collections = [collection];
    controller.selectCollection(collection);
    controller.setRunIterations(1);
    client.onSend = (document) {
      final decoded = jsonDecode(document) as Map<String, dynamic>;
      if ('${decoded['url']}'.endsWith('/fail')) {
        throw Exception('relay echoed $sentinel');
      }
      return proto.ApiSendResponse(
        status: 200,
        body: utf8.encode(jsonEncode({'echo': sentinel})),
        headers: [
          proto.Header(name: 'content-type', value: 'application/json'),
          proto.Header(name: 'authorization', value: 'Bearer $sentinel'),
        ],
      );
    };

    await controller.startRun();

    expect(client.sentDocuments, hasLength(2));
    final sent = jsonDecode(client.sentDocuments.first) as Map;
    expect(
      (sent['headers'] as List).cast<Map>().any(
        (header) =>
            header['name'] == 'Authorization' &&
            header['value'] == 'Bearer $sentinel',
      ),
      isTrue,
    );
    final run = controller.run!;
    expect(run.finished, isTrue);
    expect(run.rows, hasLength(2));
    expect(run.rows[0].extracted['echoed'], sentinel);
    expect(run.rows[1].error, isNot(contains(sentinel)));
    expect(run.reportPath, isNotNull);

    final jsonReport = File(run.reportPath!).readAsStringSync();
    expect(jsonReport, isNot(contains(sentinel)));
    expect(jsonReport, contains('"echoed"'));

    final junitPath = await controller.exportRunReport(
      format: ApiRunReportFormat.junit,
    );
    expect(File(junitPath).readAsStringSync(), isNot(contains(sentinel)));

    final sarifPath = await controller.exportRunReport(
      format: ApiRunReportFormat.sarif,
    );
    expect(File(sarifPath).readAsStringSync(), isNot(contains(sentinel)));

    expect(
      controller.redactSecret('header: Bearer $sentinel trailing'),
      isNot(contains(sentinel)),
    );
  });

  test('session load, injection, origin-block, expiry and clear warnings and '
      'errors never contain the token', () async {
    const sentinel = 'htk-session-warning-sentinel-c3d4e5f6';

    // Injection: allowed origin produces no warnings.
    await controller.saveCollectionSession(_session('col_1', sentinel));
    final allowed = _collection();
    final wire = await controller.buildSendDocument(
      allowed.requests.single,
      allowed,
    );
    expect(jsonEncode(wire), contains(sentinel));
    expect(controller.sessionWarnings, isEmpty);

    // Origin-block.
    final blocked = _collection(
      id: 'col_1',
      requests: [
        ApiRequest(
          id: 'req_blocked',
          spec: ApiRequestSpec(url: 'https://evil.test/v1/items'),
        ),
      ],
    );
    final blockedWire = await controller.buildSendDocument(
      blocked.requests.single,
      blocked,
    );
    expect(jsonEncode(blockedWire), isNot(contains(sentinel)));
    expect(controller.sessionWarnings.join('\n'), contains('allow-list'));
    expect(controller.sessionWarnings.join('\n'), isNot(contains(sentinel)));

    // Clear: even a cookie-clear error echoing the token is redacted.
    client.clearCookiesError = Exception('cookie clear failed for $sentinel');
    final clearWarnings = <String>[];
    expect(
      await controller.clearCollectionSession(allowed, warnings: clearWarnings),
      isFalse,
    );
    expect(clearWarnings.join('\n'), contains('cookies'));
    expect(clearWarnings.join('\n'), isNot(contains(sentinel)));
    expect(await secrets.read(apiSessionSecretAccount('col_1')), isNull);
    client.clearCookiesError = null;

    // Expiry through the store and through session injection.
    final expiryWarnings = <String>[];
    await sessions.save(
      _session(
        'col_expired',
        sentinel,
        expiresAt: DateTime.now().toUtc().subtract(const Duration(minutes: 1)),
      ),
    );
    expect(
      await sessions.load('col_expired', warnings: expiryWarnings),
      isNull,
    );
    expect(expiryWarnings.join('\n'), contains('expired'));
    expect(expiryWarnings.join('\n'), isNot(contains(sentinel)));

    await sessions.save(
      _session(
        'col_inject_expired',
        sentinel,
        expiresAt: DateTime.now().toUtc().subtract(const Duration(minutes: 1)),
      ),
    );
    final expiredCollection = _collection(
      id: 'col_inject_expired',
      requests: [
        ApiRequest(
          id: 'req_expired',
          spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
        ),
      ],
    );
    final expiredWire = await controller.buildSendDocument(
      expiredCollection.requests.single,
      expiredCollection,
    );
    expect(jsonEncode(expiredWire), isNot(contains(sentinel)));
    expect(controller.sessionWarnings.join('\n'), contains('expired'));
    expect(controller.sessionWarnings.join('\n'), isNot(contains(sentinel)));

    // Malformed metadata JSON must not echo its contents (which may hold a
    // pasted or legacy plaintext token) through the decode error.
    File(sessions.path).writeAsStringSync(
      '{"sessions": {"col_bad": {"kind": "body", "token": "$sentinel"',
    );
    final malformedWarnings = <String>[];
    expect(await sessions.load('col_bad', warnings: malformedWarnings), isNull);
    expect(malformedWarnings.join('\n'), contains('not valid JSON'));
    expect(malformedWarnings.join('\n'), isNot(contains(sentinel)));

    File(sessions.path).deleteSync();
    await sessions.save(_session('col_unreadable', sentinel));
    final decoded = jsonDecode(
      File(sessions.path).readAsStringSync(),
    ) as Map<String, dynamic>;
    ((decoded['sessions'] as Map)['col_unreadable'] as Map)['created_at'] =
        'not-a-date-$sentinel';
    File(sessions.path).writeAsStringSync(jsonEncode(decoded));
    final unreadableWarnings = <String>[];
    expect(
      await sessions.load('col_unreadable', warnings: unreadableWarnings),
      isNull,
    );
    expect(unreadableWarnings.join('\n'), contains('unreadable'));
    expect(unreadableWarnings.join('\n'), isNot(contains(sentinel)));
    expect(
      await secrets.read(apiSessionSecretAccount('col_unreadable')),
      isNull,
    );

    // Missing secure token.
    await sessions.save(_session('col_missing', sentinel));
    await secrets.delete(apiSessionSecretAccount('col_missing'));
    final missingWarnings = <String>[];
    expect(
      await sessions.load('col_missing', warnings: missingWarnings),
      isNull,
    );
    expect(missingWarnings.join('\n'), contains('unavailable'));
    expect(missingWarnings.join('\n'), isNot(contains(sentinel)));
  });

  test(
    'clear, expiry and deletion remove token from secret store and metadata',
    () async {
      const sentinel = 'htk-session-cleanup-sentinel-d4e5f6a7';

      // Clear.
      await controller.saveCollectionSession(_session('col_clear', sentinel));
      expect(
        await secrets.read(apiSessionSecretAccount('col_clear')),
        sentinel,
      );
      expect(File(sessions.path).readAsStringSync(), isNot(contains(sentinel)));
      expect(
        await controller.clearCollectionSession(_collection(id: 'col_clear')),
        isTrue,
      );
      expect(await secrets.read(apiSessionSecretAccount('col_clear')), isNull);
      final afterClear = File(sessions.path).readAsStringSync();
      expect(afterClear, isNot(contains(sentinel)));
      expect(
        (jsonDecode(afterClear)['sessions'] as Map).containsKey('col_clear'),
        isFalse,
      );
      expect(await sessions.load('col_clear'), isNull);

      // Expiry.
      await sessions.save(
        _session('col_expired', sentinel, expiresAt: DateTime.utc(2000)),
      );
      expect(
        await secrets.read(apiSessionSecretAccount('col_expired')),
        sentinel,
      );
      final expiryWarnings = <String>[];
      expect(
        await sessions.load('col_expired', warnings: expiryWarnings),
        isNull,
      );
      expect(expiryWarnings.join('\n'), contains('expired'));
      expect(expiryWarnings.join('\n'), isNot(contains(sentinel)));
      expect(
        await secrets.read(apiSessionSecretAccount('col_expired')),
        isNull,
      );
      final afterExpiry = File(sessions.path).readAsStringSync();
      expect(afterExpiry, isNot(contains(sentinel)));
      expect(
        (jsonDecode(afterExpiry)['sessions'] as Map).containsKey('col_expired'),
        isFalse,
      );

      // Collection deletion.
      final deleting = _collection(id: 'col_delete');
      controller.collections = [deleting];
      controller.selectedCollectionId = deleting.id;
      await controller.saveCollectionSession(_session('col_delete', sentinel));
      expect(
        await secrets.read(apiSessionSecretAccount('col_delete')),
        sentinel,
      );
      await controller.deleteCollection(deleting);
      expect(client.deletedCollections, contains('col_delete'));
      expect(controller.collections, isEmpty);
      expect(await secrets.read(apiSessionSecretAccount('col_delete')), isNull);
      final afterDelete = File(sessions.path).readAsStringSync();
      expect(afterDelete, isNot(contains(sentinel)));
      expect(
        (jsonDecode(afterDelete)['sessions'] as Map).containsKey('col_delete'),
        isFalse,
      );
      expect(await sessions.load('col_delete'), isNull);
    },
  );

  test(
    'plaintext token residue in session metadata is stripped on load',
    () async {
      const sentinel = 'htk-session-legacy-metadata-sentinel-e5f6a7b8';
      await sessions.save(_session('col_1', sentinel));
      final decoded = jsonDecode(
        File(sessions.path).readAsStringSync(),
      ) as Map<String, dynamic>;
      ((decoded['sessions'] as Map)['col_1'] as Map)['token'] = sentinel;
      File(sessions.path).writeAsStringSync(jsonEncode(decoded));
      expect(File(sessions.path).readAsStringSync(), contains(sentinel));

      final warnings = <String>[];
      final loaded = await sessions.load('col_1', warnings: warnings);
      expect(loaded, isNotNull);
      expect(loaded!.token, sentinel);
      expect(warnings.join('\n'), isNot(contains(sentinel)));
      final metadata = File(sessions.path).readAsStringSync();
      expect(metadata, isNot(contains(sentinel)));
      expect(metadata, isNot(contains('"token"')));
    },
  );

  test('short session tokens and plugin errors are redacted', () async {
    const shortToken = 'q7';
    await controller.saveCollectionSession(_session('col_1', shortToken));
    expect(
      controller.redactSecret('token=$shortToken!'),
      isNot(contains(shortToken)),
    );

    final collection = _collection();
    await controller.send(
      collection.requests.single,
      collection,
      beforeSend: (document) async {
        throw Exception('plugin transform failed: ${jsonEncode(document)}');
      },
    );
    expect(controller.sendError, isNotNull);
    expect(controller.sendError, contains('plugin transform failed'));
    expect(controller.sendError, isNot(contains(shortToken)));
  });
}
