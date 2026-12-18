import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_session.dart';
import 'package:htk_desktop/src/api/api_session_store.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/auth/cookie_jar.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

class _FakeApiClient implements CaptureClient {
  final List<String> sentDocuments = [];
  final List<String> clearedCookies = [];
  String? deleted;

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    sentDocuments.add(document);
    return proto.ApiSendResponse(
      status: 200,
      body: utf8.encode('{}'),
      headers: [proto.Header(name: 'content-type', value: 'application/json')],
    );
  }

  @override
  Future<proto.ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => proto.ApiHistoryResponse();

  @override
  Future<void> deleteApiCollection(String id) async {
    deleted = id;
  }

  @override
  Future<void> clearApiCookies(String id) async {
    clearedCookies.add(id);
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

ApiCollection _collection({ApiAuth? auth, List<ApiRequest>? requests}) =>
    ApiCollection(
      id: 'col_1',
      name: 'Session API',
      auth: auth,
      items:
          requests ??
          [
            ApiRequest(
              id: 'req_1',
              spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
            ),
          ],
    );

void main() {
  late Directory temp;
  late MemorySecretStore secrets;
  late ApiEnvironmentStore environments;
  late ApiSessionStore sessions;
  late _FakeApiClient client;
  late ApiWorkspaceController controller;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('htk-session-inject');
    secrets = MemorySecretStore();
    environments = ApiEnvironmentStore(
      directory: '${temp.path}/api-environments',
      globalsPath: '${temp.path}/api-globals.json',
    );
    sessions = ApiSessionStore(
      secretStore: secrets,
      path: '${temp.path}/api-sessions.json',
    );
    client = _FakeApiClient();
    controller = ApiWorkspaceController(
      downloadDirectory: temp.path,
      secretStore: secrets,
      environmentStore: environments,
      sessionStore: sessions,
      cookieJarStore: CookieJarStore(path: '${temp.path}/cookies.json'),
    );
    controller.setClient(client, connected: true);
  });

  tearDown(() {
    controller.dispose();
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  group('collection session auth migration', () {
    test('new collections default to session and new requests inherit', () {
      final collection = ApiCollection();
      expect(collection.version, apiCollectionVersion);
      expect(collection.version, 3);
      expect(collection.auth.type, ApiAuthType.session);
      final request = ApiRequest();
      expect(request.auth.type, ApiAuthType.inherit);
      expect(collection.authFor(request).type, ApiAuthType.session);
    });

    test('v2 inherit collection auth migrates to session while keeping '
        'configured and explicit auth', () {
      final collection = ApiCollection.fromJson({
        'version': 2,
        'name': 'Legacy',
        'auth': {'type': 'inherit'},
        'items': [
          {'type': 'request', 'name': 'Inherits', 'method': 'GET'},
          {
            'type': 'request',
            'name': 'Disabled',
            'method': 'GET',
            'auth': {'type': 'none'},
          },
          {
            'type': 'request',
            'name': 'Static',
            'method': 'GET',
            'auth': {'type': 'bearer', 'token': 'static-token'},
          },
        ],
      });
      expect(collection.auth.type, ApiAuthType.session);
      final inherits = collection.requests.elementAt(0);
      final disabled = collection.requests.elementAt(1);
      final staticAuth = collection.requests.elementAt(2);
      expect(inherits.auth.type, ApiAuthType.inherit);
      expect(collection.authFor(inherits).type, ApiAuthType.session);
      expect(disabled.auth.type, ApiAuthType.none);
      expect(collection.authFor(disabled).type, ApiAuthType.none);
      expect(staticAuth.auth.type, ApiAuthType.bearer);
      expect(collection.authFor(staticAuth).type, ApiAuthType.bearer);
    });

    test('configured collection auth is never overwritten by migration', () {
      for (final type in [
        ApiAuthType.basic,
        ApiAuthType.bearer,
        ApiAuthType.apiKey,
        ApiAuthType.oauth2,
        ApiAuthType.digest,
        ApiAuthType.none,
      ]) {
        final collection = ApiCollection.fromJson({
          'version': 2,
          'name': 'Configured',
          'auth': {'type': type.name},
          'items': <dynamic>[],
        });
        expect(collection.auth.type, type, reason: type.name);
      }
    });

    test(
      'missing auth defaults to session; v3 explicit inherit is preserved',
      () {
        final missing = ApiCollection.fromJson({
          'name': 'No auth field',
          'items': <dynamic>[],
        });
        expect(missing.auth.type, ApiAuthType.session);

        final explicit = ApiCollection.fromJson({
          'version': 3,
          'name': 'Explicit inherit',
          'auth': {'type': 'inherit'},
          'items': <dynamic>[],
        });
        expect(explicit.auth.type, ApiAuthType.inherit);
      },
    );

    test('session auth round-trips in JSON and adds no header by itself', () {
      final auth = ApiAuth.fromJson({'type': 'session'});
      expect(auth.type, ApiAuthType.session);
      expect(auth.toJson()['type'], 'session');
      expect(auth.authorizationValue, isNull);
      expect(auth.isConfigured, isTrue);
      expect(
        ApiRequest().auth.effective(collection: auth).type,
        ApiAuthType.session,
      );
      final wire = ApiRequest(spec: ApiRequestSpec(url: 'https://api.test'))
          .toSendJson(collection: ApiCollection(auth: auth));
      expect(
        (wire['headers'] as List).cast<Map>().any(
          (header) => header['name'] == 'Authorization',
        ),
        isFalse,
      );
    });
  });

  group('session injection', () {
    test('injects a body session as Bearer for an allowed origin', () async {
      await controller.saveCollectionSession(
        _session('col_1', 'session-secret-token'),
      );
      final collection = _collection();
      final request = collection.requests.single;

      final document = await controller.buildSendDocument(request, collection);

      final headers = (document['headers'] as List).cast<Map>();
      expect(
        headers.singleWhere((header) => header['name'] == 'Authorization'),
        {'name': 'Authorization', 'value': 'Bearer session-secret-token'},
      );
      expect(controller.sessionWarnings, isEmpty);
      expect(
        controller.redactSecret('echo session-secret-token'),
        isNot(contains('session-secret-token')),
      );
      // The saved request itself never contains the session token.
      expect(
        jsonEncode(request.toJson()),
        isNot(contains('session-secret-token')),
      );
    });

    test(
      'session tokens with pasted CRLF or whitespace are normalized',
      () async {
        await controller.saveCollectionSession(
          _session('col_1', '  session-\r\nsecret-token \n'),
        );
        final collection = _collection();
        final document = await controller.buildSendDocument(
          collection.requests.single,
          collection,
        );
        expect(
          (document['headers'] as List).cast<Map>().singleWhere(
            (header) => header['name'] == 'Authorization',
          )['value'],
          'Bearer session-secret-token',
        );
        expect(
          controller.redactSecret('echo session-secret-token'),
          isNot(contains('session-secret-token')),
        );
      },
    );

    test(
      'controller send uses the active session and keeps it out of storage',
      () async {
        await controller.saveCollectionSession(
          _session('col_1', 'session-secret-token'),
        );
        final collection = _collection();
        await controller.send(collection.requests.single, collection);

        expect(controller.sendError, isNull);
        expect(controller.response!.status, 200);
        final sent = jsonDecode(client.sentDocuments.single) as Map;
        expect(
          (sent['headers'] as List).cast<Map>().singleWhere(
            (header) => header['name'] == 'Authorization',
          )['value'],
          'Bearer session-secret-token',
        );
        final metadata = File(sessions.path).readAsStringSync();
        expect(metadata, isNot(contains('session-secret-token')));
        expect(
          await secrets.read(apiSessionSecretAccount('col_1')),
          'session-secret-token',
        );
      },
    );

    test('canonical default ports match the session allow-list', () async {
      await controller.saveCollectionSession(
        _session('col_1', 'session-secret-token'),
      );
      final collection = _collection(
        requests: [
          ApiRequest(
            id: 'req_1',
            spec: ApiRequestSpec(url: 'https://api.test:443/v1/items'),
          ),
        ],
      );
      final document = await controller.buildSendDocument(
        collection.requests.single,
        collection,
      );
      expect(
        (document['headers'] as List).cast<Map>().any(
          (header) =>
              header['name'] == 'Authorization' &&
              header['value'] == 'Bearer session-secret-token',
        ),
        isTrue,
      );
    });

    test('does not leak the session token to a disallowed origin', () async {
      await controller.saveCollectionSession(
        _session('col_1', 'session-secret-token'),
      );
      final collection = _collection(
        requests: [
          ApiRequest(
            id: 'req_1',
            spec: ApiRequestSpec(url: 'https://evil.test/v1/items'),
          ),
        ],
      );
      final document = await controller.buildSendDocument(
        collection.requests.single,
        collection,
      );
      expect(jsonEncode(document), isNot(contains('session-secret-token')));
      expect(
        (document['headers'] as List).cast<Map>().any(
          (header) => header['name'] == 'Authorization',
        ),
        isFalse,
      );
      expect(controller.sessionWarnings.join('\n'), contains('allow-list'));
      expect(
        controller.sessionWarnings.join('\n'),
        isNot(contains('session-secret-token')),
      );
    });

    test('a manual Authorization header wins over the session token', () async {
      await controller.saveCollectionSession(
        _session('col_1', 'session-secret-token'),
      );
      final collection = _collection(
        requests: [
          ApiRequest(
            id: 'req_1',
            spec: ApiRequestSpec(
              url: 'https://api.test/v1/items',
              headers: [
                ApiKeyValue(key: 'Authorization', value: 'Bearer manual-token'),
              ],
            ),
          ),
        ],
      );
      final document = await controller.buildSendDocument(
        collection.requests.single,
        collection,
      );
      final authHeaders = (document['headers'] as List)
          .cast<Map>()
          .where((header) => header['name'] == 'Authorization')
          .toList();
      expect(authHeaders, hasLength(1));
      expect(authHeaders.single['value'], 'Bearer manual-token');
      expect(jsonEncode(document), isNot(contains('session-secret-token')));
    });

    test(
      'request auth none or another type overrides collection session',
      () async {
        await controller.saveCollectionSession(
          _session('col_1', 'session-secret-token'),
        );
        final disabled = _collection(
          requests: [
            ApiRequest(
              id: 'req_none',
              spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
              auth: ApiAuth(type: ApiAuthType.none),
            ),
          ],
        );
        final noneDocument = await controller.buildSendDocument(
          disabled.requests.single,
          disabled,
        );
        expect(
          (noneDocument['headers'] as List).cast<Map>().any(
            (header) => header['name'] == 'Authorization',
          ),
          isFalse,
        );

        final explicit = _collection(
          requests: [
            ApiRequest(
              id: 'req_bearer',
              spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
              auth: ApiAuth(type: ApiAuthType.bearer, token: 'request-token'),
            ),
          ],
        );
        final bearerDocument = await controller.buildSendDocument(
          explicit.requests.single,
          explicit,
        );
        expect(
          (bearerDocument['headers'] as List).cast<Map>().singleWhere(
            (header) => header['name'] == 'Authorization',
          )['value'],
          'Bearer request-token',
        );

        final explicitSession = _collection(
          requests: [
            ApiRequest(
              id: 'req_session',
              spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
              auth: ApiAuth(type: ApiAuthType.session),
            ),
          ],
        );
        final sessionDocument = await controller.buildSendDocument(
          explicitSession.requests.single,
          explicitSession,
        );
        expect(
          (sessionDocument['headers'] as List).cast<Map>().singleWhere(
            (header) => header['name'] == 'Authorization',
          )['value'],
          'Bearer session-secret-token',
        );
      },
    );

    test('configured collection auth is used instead of the session', () async {
      await controller.saveCollectionSession(
        _session('col_1', 'session-secret-token'),
      );
      final collection = _collection(
        auth: ApiAuth(type: ApiAuthType.bearer, token: 'collection-token'),
      );
      final document = await controller.buildSendDocument(
        collection.requests.single,
        collection,
      );
      expect(
        (document['headers'] as List).cast<Map>().singleWhere(
          (header) => header['name'] == 'Authorization',
        )['value'],
        'Bearer collection-token',
      );
      expect(jsonEncode(document), isNot(contains('session-secret-token')));
    });

    test(
      'suppresses daemon jar cookies until a cookie session is applied',
      () async {
        final collection = _collection();
        final request = collection.requests.single;

        // Before Apply: response Set-Cookie may be stored, but no existing
        // jar cookie is sent. This prevents login cookies auto-authenticating
        // subsequent calls before a session is applied.
        var document = await controller.buildSendDocument(request, collection);
        var settings = document['settings'] as Map;
        expect(settings['cookies'], isTrue);
        expect(settings['send_cookies'], isFalse);

        // Applying a cookie session enables the jar cookies.
        await controller.saveCollectionSession(
          _session(
            'col_1',
            'cookie-session-secret',
            kind: ApiSessionTokenKind.cookie,
          ),
        );
        document = await controller.buildSendDocument(request, collection);
        settings = document['settings'] as Map;
        expect(settings['cookies'], isTrue);
        expect(settings['send_cookies'], isTrue);

        // A body session uses Authorization only; stale jar cookies stay off.
        await controller.saveCollectionSession(
          _session('col_1', 'body-session-secret'),
        );
        document = await controller.buildSendDocument(request, collection);
        settings = document['settings'] as Map;
        expect(settings['send_cookies'], isFalse);
        expect(
          (document['headers'] as List).cast<Map>().any(
            (header) =>
                header['name'] == 'Authorization' &&
                header['value'] == 'Bearer body-session-secret',
          ),
          isTrue,
        );

        // Explicit request auth none on a session collection also disables
        // session cookie sending.
        await controller.saveCollectionSession(
          _session(
            'col_1',
            'cookie-session-secret',
            kind: ApiSessionTokenKind.cookie,
          ),
        );
        final disabled = _collection(
          requests: [
            ApiRequest(
              id: 'req_none',
              spec: ApiRequestSpec(url: 'https://api.test/v1/items'),
              auth: ApiAuth(type: ApiAuthType.none),
            ),
          ],
        );
        document = await controller.buildSendDocument(
          disabled.requests.single,
          disabled,
        );
        expect((document['settings'] as Map)['send_cookies'], isFalse);
        expect(
          (document['headers'] as List).cast<Map>().any(
            (header) => header['name'] == 'Authorization',
          ),
          isFalse,
        );

        // Non-session collections keep the existing daemon cookie behavior.
        final bearerCollection = _collection(
          auth: ApiAuth(type: ApiAuthType.bearer, token: 'static-token'),
        );
        document = await controller.buildSendDocument(
          bearerCollection.requests.single,
          bearerCollection,
        );
        expect(
          (document['settings'] as Map).containsKey('send_cookies'),
          isFalse,
        );
      },
    );

    test(
      'no active session sends unauthenticated without blocking login',
      () async {
        final collection = _collection();
        final document = await controller.buildSendDocument(
          collection.requests.single,
          collection,
        );
        expect(
          (document['headers'] as List).cast<Map>().any(
            (header) => header['name'] == 'Authorization',
          ),
          isFalse,
        );
        expect(controller.sessionWarnings, isEmpty);
      },
    );

    test('expired sessions are cleared and not injected', () async {
      final now = DateTime.now().toUtc();
      await sessions.save(
        _session(
          'col_1',
          'expired-session-token',
          expiresAt: now.subtract(const Duration(minutes: 1)),
        ),
      );
      final collection = _collection();
      final document = await controller.buildSendDocument(
        collection.requests.single,
        collection,
      );
      expect(jsonEncode(document), isNot(contains('expired-session-token')));
      expect(
        (document['headers'] as List).cast<Map>().any(
          (header) => header['name'] == 'Authorization',
        ),
        isFalse,
      );
      expect(controller.sessionWarnings.join('\n'), contains('expired'));
      expect(await sessions.load('col_1'), isNull);
      expect(await secrets.read(apiSessionSecretAccount('col_1')), isNull);
    });

    test('cookie sessions add no header and still mask their token', () async {
      await controller.saveCollectionSession(
        _session(
          'col_1',
          'cookie-session-token',
          kind: ApiSessionTokenKind.cookie,
        ),
      );
      final collection = _collection();
      final document = await controller.buildSendDocument(
        collection.requests.single,
        collection,
      );
      expect(
        (document['headers'] as List).cast<Map>().any(
          (header) => header['name'] == 'Authorization',
        ),
        isFalse,
      );
      expect(
        controller.redactSecret('cookie-session-token'),
        isNot(contains('cookie-session-token')),
      );
    });

    test(
      'clearCollectionSession clears secure storage and daemon cookies',
      () async {
        final collection = _collection();
        await controller.saveCollectionSession(
          _session('col_1', 'session-secret-token'),
        );

        expect(await controller.clearCollectionSession(collection), isTrue);
        expect(client.clearedCookies, ['col_1']);
        expect(await sessions.load('col_1'), isNull);
        expect(await secrets.read(apiSessionSecretAccount('col_1')), isNull);
      },
    );

    test('deleting a collection clears its stored session', () async {
      await controller.saveCollectionSession(
        _session('col_1', 'session-secret-token'),
      );
      final collection = _collection();
      controller.collections = [collection];

      await controller.deleteCollection(collection);

      expect(client.deleted, 'col_1');
      expect(controller.collections, isEmpty);
      expect(await sessions.load('col_1'), isNull);
      expect(await secrets.read(apiSessionSecretAccount('col_1')), isNull);
    });

    test(
      'default session store sits beside the injected environment store',
      () {
        final defaulted = ApiWorkspaceController(
          secretStore: secrets,
          environmentStore: environments,
        );
        addTearDown(defaulted.dispose);
        expect(
          defaulted.sessionStore.path,
          '${temp.path}${Platform.pathSeparator}api-sessions.json',
        );
      },
    );
  });
}
