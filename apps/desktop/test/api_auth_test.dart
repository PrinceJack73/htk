import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_history.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_oauth.dart';

ApiResponseView _jsonResponse(Object? value, {int status = 200}) =>
    ApiResponseView(
      status: status,
      headers: [ApiKeyValue(key: 'content-type', value: 'application/json')],
      body: Uint8List.fromList(utf8.encode(jsonEncode(value))),
    );

void main() {
  group('auth header generation', () {
    test('basic and bearer become Authorization headers', () {
      final basic = ApiRequest(
        auth: ApiAuth(type: ApiAuthType.basic, username: 'u', password: 'p'),
      ).toSendJson();
      final headers = (basic['headers'] as List).cast<Map>();
      expect(
        headers.singleWhere((h) => h['name'] == 'Authorization')['value'],
        'Basic ${base64Encode(utf8.encode('u:p'))}',
      );

      final bearer = ApiRequest(
        auth: ApiAuth(type: ApiAuthType.bearer, token: 'tok'),
      ).toSendJson();
      expect(
        ((bearer['headers'] as List).cast<Map>()).singleWhere(
          (h) => h['name'] == 'Authorization',
        )['value'],
        'Bearer tok',
      );
    });

    test('pasted bearer tokens are normalized for Authorization', () {
      for (final raw in [
        '  tok\r\n',
        'Bearer tok\n',
        'bearer\t tok',
        'to\r\nk',
        '\uFEFF tok \u00A0',
        '\n\tBearer   tok\r\n',
      ]) {
        final json = ApiRequest(
          auth: ApiAuth(type: ApiAuthType.bearer, token: raw),
        ).toSendJson();
        final headers = (json['headers'] as List).cast<Map>();
        expect(
          headers.singleWhere((h) => h['name'] == 'Authorization')['value'],
          'Bearer tok',
          reason: 'raw token ${raw.codeUnits}',
        );
      }

      for (final raw in [
        '',
        '   ',
        '\r\n',
        '\u200B',
        'Bearer ',
        'Bearer\r\n',
      ]) {
        final json = ApiRequest(
          auth: ApiAuth(type: ApiAuthType.bearer, token: raw),
        ).toSendJson();
        expect(
          (json['headers'] as List).cast<Map>().any(
            (h) => h['name'] == 'Authorization',
          ),
          isFalse,
          reason: 'raw token ${raw.codeUnits}',
        );
      }

      final oauth = ApiRequest(
        auth: ApiAuth(type: ApiAuthType.oauth2, token: 'Bearer  tok\r\n'),
      ).toSendJson();
      expect(
        (oauth['headers'] as List).cast<Map>().singleWhere(
          (h) => h['name'] == 'Authorization',
        )['value'],
        'Bearer tok',
      );
    });

    test('API key can be a header or a query parameter', () {
      final header = ApiRequest(
        auth: ApiAuth(
          type: ApiAuthType.apiKey,
          apiKeyName: 'X-Key',
          apiKeyValue: 'v',
        ),
      ).toSendJson();
      expect(
        ((header['headers'] as List).cast<Map>()).singleWhere(
          (h) => h['name'] == 'X-Key',
        )['value'],
        'v',
      );

      final query = ApiRequest(
        spec: ApiRequestSpec(url: 'https://api.test/v1'),
        params: [ApiKeyValue(key: 'q', value: 'a b')],
        auth: ApiAuth(
          type: ApiAuthType.apiKey,
          apiKeyName: 'api_key',
          apiKeyValue: 'v v',
          apiKeyInHeader: false,
        ),
      ).toSendJson();
      expect(query['url'], 'https://api.test/v1?q=a+b&api_key=v+v');
    });

    test('digest is passed through in auth, not as a header', () {
      final json = ApiRequest(
        auth: ApiAuth(type: ApiAuthType.digest, username: 'u', password: 'p'),
      ).toSendJson();
      expect(json['auth'], {
        'type': 'digest',
        'username': 'u',
        'password': 'p',
      });
      expect(
        (json['headers'] as List).cast<Map>().any(
          (header) => header['name'] == 'Authorization',
        ),
        isFalse,
      );
    });

    test('inherit takes the collection auth; none disables it', () {
      final collection = ApiCollection(
        id: 'col_1',
        auth: ApiAuth(type: ApiAuthType.bearer, token: 'collection'),
      );
      final inherited = ApiRequest().toSendJson(collection: collection);
      expect(
        ((inherited['headers'] as List).cast<Map>()).singleWhere(
          (h) => h['name'] == 'Authorization',
        )['value'],
        'Bearer collection',
      );

      final disabled = ApiRequest(auth: ApiAuth(type: ApiAuthType.none))
          .toSendJson(collection: collection);
      expect(
        (disabled['headers'] as List).cast<Map>().any(
          (h) => h['name'] == 'Authorization',
        ),
        isFalse,
      );
    });

    test('an explicit request auth overrides the collection', () {
      final collection = ApiCollection(
        id: 'col_1',
        auth: ApiAuth(type: ApiAuthType.bearer, token: 'collection'),
      );
      final request = ApiRequest(
        auth: ApiAuth(type: ApiAuthType.bearer, token: 'request'),
      );
      final json = request.toSendJson(collection: collection);
      expect(
        ((json['headers'] as List).cast<Map>()).singleWhere(
          (h) => h['name'] == 'Authorization',
        )['value'],
        'Bearer request',
      );
    });
  });

  group('OAuth 2.0', () {
    test('client credentials exchange, cache and expiry', () async {
      var now = DateTime.utc(2026, 1, 1);
      final documents = <Map<String, dynamic>>[];
      final provider = OAuth2TokenProvider(
        clock: () => now,
        send: (document) async {
          documents.add(jsonDecode(document) as Map<String, dynamic>);
          return _jsonResponse({
            'access_token': 'token-${documents.length}',
            'token_type': 'Bearer',
            'expires_in': 3600,
          });
        },
      );
      final auth = ApiAuth(
        type: ApiAuthType.oauth2,
        oauthTokenUrl: 'https://auth.test/token',
        oauthClientId: 'client',
        oauthClientSecret: 'secret',
        oauthScope: 'read write',
      );
      expect(await provider.obtain(auth), 'Bearer token-1');
      expect(await provider.obtain(auth), 'Bearer token-1');
      expect(provider.requestCount, 1);
      expect(documents.length, 1);

      final sent = documents.single;
      expect(sent['method'], 'POST');
      expect(sent['url'], 'https://auth.test/token');
      final body = sent['body'] as Map;
      expect(body['text'], contains('grant_type=client_credentials'));
      expect(body['text'], contains('client_id=client'));
      expect(body['text'], contains('client_secret=secret'));
      expect(body['text'], contains('scope=read+write'));

      now = now.add(const Duration(hours: 2));
      expect(await provider.obtain(auth), 'Bearer token-2');
      expect(provider.requestCount, 2);
    });

    test('password grant includes resource credentials', () async {
      final documents = <Map<String, dynamic>>[];
      final provider = OAuth2TokenProvider(
        send: (document) async {
          documents.add(jsonDecode(document) as Map<String, dynamic>);
          return _jsonResponse({'access_token': 'abc', 'expires_in': 60});
        },
      );
      final auth = ApiAuth(
        type: ApiAuthType.oauth2,
        oauthTokenUrl: 'https://auth.test/token',
        oauthClientId: 'client',
        oauthGrant: ApiOAuth2Grant.password,
        username: 'user',
        password: 'pass',
      );
      expect(await provider.obtain(auth), 'Bearer abc');
      final body = (documents.single['body'] as Map)['text'] as String;
      expect(body, contains('grant_type=password'));
      expect(body, contains('username=user'));
      expect(body, contains('password=pass'));
    });

    test('refresh token grant exchanges the stored refresh token', () async {
      final documents = <Map<String, dynamic>>[];
      final provider = OAuth2TokenProvider(
        send: (document) async {
          documents.add(jsonDecode(document) as Map<String, dynamic>);
          return _jsonResponse({
            'access_token': 'fresh',
            'token_type': 'Bearer',
            'expires_in': 120,
          });
        },
      );
      final auth = ApiAuth(
        type: ApiAuthType.oauth2,
        oauthTokenUrl: 'https://auth.test/token',
        oauthClientId: 'client',
        oauthClientSecret: 'secret',
        oauthScope: 'read',
        oauthGrant: ApiOAuth2Grant.refreshToken,
        oauthRefreshToken: 'refresh-1',
      );

      expect(await provider.obtain(auth), 'Bearer fresh');
      expect(provider.requestCount, 1);

      final body = (documents.single['body'] as Map)['text'] as String;
      expect(body, contains('grant_type=refresh_token'));
      expect(body, contains('refresh_token=refresh-1'));
      expect(body, contains('client_id=client'));
      expect(body, contains('client_secret=secret'));
      expect(body, contains('scope=read'));
      expect(body, isNot(contains('username=')));
      expect(body, isNot(contains('password=')));
    });

    test('a refresh response exposes rotation, expiry and cache migration', () async {
      final now = DateTime.utc(2026, 1, 1, 12);
      final provider = OAuth2TokenProvider(
        clock: () => now,
        send: (_) async => _jsonResponse({
          'access_token': 'access-2',
          'token_type': 'Bearer',
          'expires_in': 600,
          'refresh_token': 'refresh-2',
          'scope': 'read write',
        }),
      );
      final auth = ApiAuth(
        type: ApiAuthType.oauth2,
        oauthTokenUrl: 'https://auth.test/token',
        oauthClientId: 'client',
        oauthClientSecret: 'secret',
        oauthGrant: ApiOAuth2Grant.refreshToken,
        oauthRefreshToken: 'refresh-1',
      );

      final token = await provider.obtainToken(auth);
      expect(token.accessToken, 'access-2');
      expect(token.headerValue, 'Bearer access-2');
      expect(token.refreshToken, 'refresh-2');
      expect(token.scope, 'read write');
      expect(token.issuedAt, now);
      expect(token.expiresAt, now.add(const Duration(minutes: 10)));

      // The response is cached under the rotated key too, so writing the new
      // refresh token into the auth document does not force a second exchange.
      final rotatedAuth = auth.copy()..oauthRefreshToken = 'refresh-2';
      final cached = await provider.obtainToken(rotatedAuth);
      expect(cached.accessToken, 'access-2');
      expect(cached.issuedAt, now);
      expect(provider.requestCount, 1);
      expect(auth.oauthRefreshToken, 'refresh-1');
    });

    test('a response without a refresh token leaves rotation empty', () async {
      final provider = OAuth2TokenProvider(
        send: (_) async =>
            _jsonResponse({'access_token': 'abc', 'expires_in': 60}),
      );
      final auth = ApiAuth(
        type: ApiAuthType.oauth2,
        oauthTokenUrl: 'https://auth.test/token',
        oauthClientId: 'client',
        oauthGrant: ApiOAuth2Grant.refreshToken,
        oauthRefreshToken: 'refresh-1',
      );
      final token = await provider.obtainToken(auth);
      expect(token.refreshToken, isNull);
      expect(token.expiresAt, isNotNull);
    });

    test('refresh token grant requires a refresh token', () async {
      final provider = OAuth2TokenProvider(
        send: (_) async => _jsonResponse({'access_token': 'never'}),
      );
      final auth = ApiAuth(
        type: ApiAuthType.oauth2,
        oauthTokenUrl: 'https://auth.test/token',
        oauthGrant: ApiOAuth2Grant.refreshToken,
      );
      await expectLater(
        provider.obtain(auth),
        throwsA(
          isA<OAuth2Exception>().having(
            (error) => error.message,
            'message',
            contains('refresh token'),
          ),
        ),
      );
      expect(provider.requestCount, 0);
    });

    test('OAuth auth round-trips including the refresh token', () {
      final auth = ApiAuth(
        type: ApiAuthType.oauth2,
        oauthTokenUrl: 'https://auth.test/token',
        oauthClientId: 'client',
        oauthClientSecret: 'secret',
        oauthScope: 'read write',
        oauthGrant: ApiOAuth2Grant.refreshToken,
        oauthRefreshToken: 'refresh-1',
        oauthLastRefreshAt: DateTime.utc(2026, 1, 1, 12),
        oauthAccessTokenExpiresAt: DateTime.utc(2026, 1, 1, 12, 10),
      );
      final parsed = ApiAuth.fromJson(auth.toJson());
      expect(parsed.type, ApiAuthType.oauth2);
      expect(parsed.oauthTokenUrl, 'https://auth.test/token');
      expect(parsed.oauthClientId, 'client');
      expect(parsed.oauthClientSecret, 'secret');
      expect(parsed.oauthScope, 'read write');
      expect(parsed.oauthGrant, ApiOAuth2Grant.refreshToken);
      expect(parsed.oauthRefreshToken, 'refresh-1');
      expect(parsed.oauthLastRefreshAt, DateTime.utc(2026, 1, 1, 12));
      expect(
        parsed.oauthAccessTokenExpiresAt,
        DateTime.utc(2026, 1, 1, 12, 10),
      );
      expect(parsed.isConfigured, isTrue);
    });

    test(
      'a failed token response is a clear exception and is not cached',
      () async {
        final provider = OAuth2TokenProvider(
          send: (_) async =>
              _jsonResponse({'error': 'invalid_client'}, status: 401),
        );
        final auth = ApiAuth(
          type: ApiAuthType.oauth2,
          oauthTokenUrl: 'https://auth.test/token',
          oauthClientId: 'client',
        );
        await expectLater(
          provider.obtain(auth),
          throwsA(
            isA<OAuth2Exception>().having(
              (error) => error.message,
              'message',
              contains('invalid_client'),
            ),
          ),
        );
        expect(provider.requestCount, 1);
      },
    );

    test('OAuth is applied as a bearer header by the request', () {
      final request = ApiRequest(
        auth: ApiAuth(
          type: ApiAuthType.oauth2,
          oauthTokenUrl: 'https://auth.test/token',
          oauthClientId: 'client',
        ),
      );
      final json = request.toSendJson(oauthToken: 'Bearer resolved');
      expect(
        ((json['headers'] as List).cast<Map>()).singleWhere(
          (h) => h['name'] == 'Authorization',
        )['value'],
        'Bearer resolved',
      );
    });
  });
}
