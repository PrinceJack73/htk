import 'dart:convert';
import 'dart:io';

import 'package:fixnum/fixnum.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/auth/cookie_jar.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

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
  final List<String> sentDocuments = [];
  final Map<String, proto.ApiSendResponse> responses = {};

  @override
  Future<List<proto.ApiCollectionDocument>> listApiCollections() async =>
      documents;

  @override
  Future<proto.ApiCollectionDocument> saveApiCollection(
    proto.ApiCollectionDocument document,
  ) async {
    saved.add(document);
    final index = documents.indexWhere((item) => item.id == document.id);
    final next = proto.ApiCollectionDocument(
      id: document.id,
      name: document.name,
      document: document.document,
      updatedAtUnixMs: Int64(1),
    );
    if (index < 0) {
      documents.add(next);
    } else {
      documents[index] = next;
    }
    return next;
  }

  @override
  Future<proto.ApiHistoryResponse> listApiHistory({
    int offset = 0,
    int limit = 100,
  }) async => proto.ApiHistoryResponse();

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    sentDocuments.add(document);
    final decoded = jsonDecode(document) as Map;
    final url = decoded['url'] as String? ?? '';
    return responses[url] ??
        proto.ApiSendResponse(status: 200, body: utf8.encode('{}'));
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

void main() {
  late Directory temp;
  late _FakeApiClient client;
  late ApiWorkspaceController controller;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('htk-auth-session');
    client = _FakeApiClient();
    controller = ApiWorkspaceController(
      downloadDirectory: temp.path,
      environmentStore: ApiEnvironmentStore(
        directory: '${temp.path}/api-environments',
        globalsPath: '${temp.path}/api-globals.json',
      ),
      cookieJarStore: CookieJarStore(path: '${temp.path}/cookies.json'),
    );
    controller.setClient(client, connected: true);
  });

  tearDown(() {
    controller.dispose();
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  List<Map> sentHeaders(Map document) =>
      (document['headers'] as List).cast<Map>();

  Map<String, dynamic> lastSent() =>
      jsonDecode(client.sentDocuments.last) as Map<String, dynamic>;

  group('OAuth token rotation persistence', () {
    test(
      'a rotated refresh token is saved with safe expiry metadata',
      () async {
        client.responses['https://auth.test/token'] = proto.ApiSendResponse(
          status: 200,
          body: utf8.encode(
            jsonEncode({
              'access_token': 'access-2',
              'token_type': 'Bearer',
              'expires_in': 600,
              'refresh_token': 'refresh-2',
            }),
          ),
        );
        final collection = ApiCollection(
          id: 'col_1',
          auth: ApiAuth(
            type: ApiAuthType.oauth2,
            oauthTokenUrl: 'https://auth.test/token',
            oauthClientId: 'client',
            oauthClientSecret: 'secret',
            oauthGrant: ApiOAuth2Grant.refreshToken,
            oauthRefreshToken: 'refresh-1',
          ),
          items: [
            ApiRequest(
              id: 'req_1',
              spec: ApiRequestSpec(url: 'https://api.test/v1'),
            ),
          ],
        );
        client.documents = [
          proto.ApiCollectionDocument(
            id: collection.id,
            name: collection.name,
            document: collection.toJsonString(),
          ),
        ];

        await controller.loadCollections();
        final loaded = controller.collections.single;
        await controller.send(loaded.requests.single, loaded);

        final sent = lastSent();
        expect(
          sentHeaders(
            sent,
          ).singleWhere((header) => header['name'] == 'Authorization')['value'],
          'Bearer access-2',
        );

        final auth = controller.collections.single.auth;
        expect(auth.oauthRefreshToken, 'refresh-2');
        expect(auth.oauthLastRefreshAt, isNotNull);
        expect(auth.oauthAccessTokenExpiresAt, isNotNull);
        expect(
          auth.oauthAccessTokenExpiresAt!.difference(auth.oauthLastRefreshAt!),
          const Duration(minutes: 10),
        );

        // The saved document carries the rotated refresh token but never the
        // short-lived access token.
        expect(client.saved, isNotEmpty);
        final saved = client.saved.last.document;
        expect(saved, contains('refresh-2'));
        expect(saved, isNot(contains('access-2')));
      },
    );

    test('request-level auth is updated in the saved request', () async {
      client.responses['https://auth.test/token'] = proto.ApiSendResponse(
        status: 200,
        body: utf8.encode(
          jsonEncode({
            'access_token': 'access-3',
            'expires_in': 300,
            'refresh_token': 'refresh-3',
          }),
        ),
      );
      final collection = ApiCollection(
        id: 'col_1',
        items: [
          ApiRequest(
            id: 'req_1',
            spec: ApiRequestSpec(url: 'https://api.test/v1'),
            auth: ApiAuth(
              type: ApiAuthType.oauth2,
              oauthTokenUrl: 'https://auth.test/token',
              oauthClientId: 'client',
              oauthGrant: ApiOAuth2Grant.refreshToken,
              oauthRefreshToken: 'refresh-1',
            ),
          ),
        ],
      );
      client.documents = [
        proto.ApiCollectionDocument(
          id: collection.id,
          name: collection.name,
          document: collection.toJsonString(),
        ),
      ];

      await controller.loadCollections();
      final request = controller.collections.single.requests.single;
      await controller.send(request, controller.collections.single);

      final auth = controller.collections.single.requests.single.auth;
      expect(auth.oauthRefreshToken, 'refresh-3');
      expect(auth.oauthLastRefreshAt, isNotNull);
      expect(auth.oauthAccessTokenExpiresAt, isNotNull);
    });
  });

  group('local cookie jar attachment', () {
    Future<void> seedJar() async {
      await controller.cookieJarStore.save([
        JarCookie(host: 'api.test', name: 'sid', value: 'abc'),
        JarCookie(
          host: 'api.test',
          name: 'old',
          value: 'gone',
          expires: DateTime.now().toUtc().subtract(const Duration(minutes: 1)),
        ),
        JarCookie(host: 'other.test', name: 'nope', value: '1'),
        JarCookie(
          host: 'api.test',
          name: 'theme',
          value: 'dark',
          domain: '.test',
        ),
      ]);
    }

    ApiCollection collectionWith({bool attach = true, String? cookieHeader}) {
      return ApiCollection(
        id: 'col_1',
        items: [
          ApiRequest(
            id: 'req_1',
            spec: ApiRequestSpec(
              url: 'https://api.test/v1/items',
              headers: [
                if (cookieHeader != null)
                  ApiKeyValue(key: 'Cookie', value: cookieHeader),
              ],
              settings: ApiSettings(attachLocalCookieJar: attach),
            ),
          ),
        ],
      );
    }

    test('adds matching, unexpired cookies only when opted in', () async {
      await seedJar();
      final collection = collectionWith();
      await controller.send(collection.requests.single, collection);

      final cookie = sentHeaders(lastSent())
          .singleWhere((header) => header['name'] == 'Cookie');
      expect(cookie['value'], 'sid=abc; theme=dark');
      expect(cookie['value'], isNot(contains('old=gone')));
      expect(cookie['value'], isNot(contains('nope=1')));
    });

    test('never overwrites a user-supplied Cookie header', () async {
      await seedJar();
      final collection = collectionWith(cookieHeader: 'manual=1');
      await controller.send(collection.requests.single, collection);

      final cookies = sentHeaders(lastSent())
          .where((header) => '${header['name']}'.toLowerCase() == 'cookie');
      expect(cookies, hasLength(1));
      expect(cookies.single['value'], 'manual=1');
    });

    test('is off by default', () async {
      await seedJar();
      final collection = collectionWith(attach: false);
      await controller.send(collection.requests.single, collection);
      expect(
        sentHeaders(lastSent())
            .any((header) => '${header['name']}'.toLowerCase() == 'cookie'),
        isFalse,
      );
    });
  });

  group('settings serialization', () {
    test('the cookie toggle defaults off and round-trips in storage', () {
      expect(ApiSettings.fromJson({}).attachLocalCookieJar, isFalse);
      final settings = ApiSettings(attachLocalCookieJar: true);
      final storage = settings.toStorageJson();
      expect(storage['attach_local_cookie_jar'], isTrue);
      expect(ApiSettings.fromJson(storage).attachLocalCookieJar, isTrue);

      // The daemon contract stays unchanged.
      expect(settings.toJson().containsKey('attach_local_cookie_jar'), isFalse);

      final request = ApiRequest(spec: ApiRequestSpec(settings: settings));
      final restored = ApiRequest.fromJson(request.toJson());
      expect(restored.spec.settings.attachLocalCookieJar, isTrue);
    });
  });
}
