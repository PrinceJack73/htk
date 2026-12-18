import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_history.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_session.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

ApiResponseView _response({
  int status = 200,
  Object? json,
  String? text,
  List<(String, String)> headers = const [],
  List<(String, String)> redirectSetCookies = const [],
}) => ApiResponseView(
  status: status,
  headers: [
    for (final (name, value) in headers) ApiKeyValue(key: name, value: value),
  ],
  redirectSetCookies: [
    for (final (name, value) in redirectSetCookies)
      ApiKeyValue(key: name, value: value),
  ],
  body: Uint8List.fromList(
    utf8.encode(text ?? (json == null ? '' : jsonEncode(json))),
  ),
);

String _jwt(Map<String, Object?> payload, {String signature = 'sig'}) {
  String segment(Object value) =>
      base64Url.encode(utf8.encode(jsonEncode(value))).replaceAll('=', '');
  return '${segment({'alg': 'HS256', 'typ': 'JWT'})}.${segment(payload)}.$signature';
}

void main() {
  final receivedAt = DateTime.utc(2026, 6, 1, 12);

  group('body token detection', () {
    test('detects preferred body fields and strips a Bearer prefix', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'access_token': 'Bearer abc.def.ghi',
            'token': 'opaque',
            'nonce': 'not-a-token',
          },
        ),
        receivedAt: receivedAt,
      );

      expect(candidates, hasLength(2));
      expect(candidates.first.token, 'abc.def.ghi');
      expect(candidates.first.kind, ApiSessionTokenKind.body);
      expect(candidates.first.path, 'access_token');
      expect(candidates[1].token, 'opaque');
      expect(candidates[1].path, 'token');
    });

    test('recognizes camelCase, snake_case and hyphenated variants', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'data': {
              'auth_token': 'one',
              'nested': {
                'session-token': 'two',
                'idToken': 'three',
                'jwt': 'header.payload.signature',
                'bearerToken': 'Bearer four',
              },
            },
          },
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.path), [
        'data.nested.jwt',
        'data.auth_token',
        'data.nested.bearerToken',
        'data.nested.session-token',
        'data.nested.idToken',
      ]);
      expect(
        candidates
            .singleWhere((candidate) => candidate.path.endsWith('bearerToken'))
            .token,
        'four',
      );
    });

    test('walks arrays and produces index-qualified paths', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'items': [
              {
                'data': {'accessToken': 'first'},
              },
              {
                'data': {'accessToken': 'second'},
              },
            ],
          },
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.path), [
        'items[0].data.accessToken',
        'items[1].data.accessToken',
      ]);
      expect(candidates.map((candidate) => candidate.token), [
        'first',
        'second',
      ]);
    });

    test('ignores non-string, empty and whitespace-only values', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'access_token': 42,
            'token': '   ',
            'jwt': 'Bearer   ',
            'auth_token': ['not', 'a', 'string'],
            'accessToken': null,
          },
        ),
        receivedAt: receivedAt,
      );

      expect(candidates, isEmpty);
    });

    test('only detects tokens in 2xx responses', () {
      for (final status in [199, 300, 301, 400, 401, 500]) {
        expect(
          detectApiSessionTokens(
            _response(status: status, json: {'access_token': 'token'}),
            receivedAt: receivedAt,
          ),
          isEmpty,
          reason: 'status $status must not produce candidates',
        );
      }

      for (final status in [200, 201, 204, 299]) {
        expect(
          detectApiSessionTokens(
            _response(status: status, json: {'access_token': 'token'}),
            receivedAt: receivedAt,
          ),
          hasLength(1),
          reason: 'status $status is a successful response',
        );
      }
    });

    test('ignores malformed, empty and non-container JSON bodies', () {
      expect(
        detectApiSessionTokens(
          _response(text: 'not json'),
          receivedAt: receivedAt,
        ),
        isEmpty,
      );
      expect(
        detectApiSessionTokens(
          _response(text: '"access_token"'),
          receivedAt: receivedAt,
        ),
        isEmpty,
      );
      expect(
        detectApiSessionTokens(_response(text: 'null'), receivedAt: receivedAt),
        isEmpty,
      );
    });

    test('includes nested fields at depth 5 but not depth 6', () {
      Object nest(int levels, String name) =>
          levels == 1 ? {'token': name} : {'level': nest(levels - 1, name)};

      final candidates = detectApiSessionTokens(
        _response(
          json: {'atLimit': nest(5, 'five'), 'pastLimit': nest(6, 'six')},
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), ['five']);
      expect(candidates.single.path, 'atLimit.level.level.level.level.token');
    });

    test('excludes refresh, csrf, xsrf, reset and verification fields', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'refresh_token': 'refresh',
            'csrf_token': 'csrf',
            'xsrfToken': 'xsrf',
            'password_reset_token': 'reset',
            'email_verification_token': 'verify',
            'access_token': 'good',
          },
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), ['good']);
    });

    test('ranks JWT-shaped values before opaque values', () {
      final jwt = _jwt({
        'exp':
            receivedAt.add(const Duration(hours: 1)).millisecondsSinceEpoch ~/
            1000,
      });
      final candidates = detectApiSessionTokens(
        _response(json: {'access_token': 'opaque-access', 'token': jwt}),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), [
        jwt,
        'opaque-access',
      ]);
    });

    test('ranks preferred names and then response order', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'id_token': 'id',
            'session_token': 'session',
            'token': 'token',
            'jwt': 'jwt',
            'bearer_token': 'bearer',
            'auth_token': 'auth',
            'access_token': 'access',
          },
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), [
        'access',
        'auth',
        'bearer',
        'jwt',
        'token',
        'session',
        'id',
      ]);
    });

    test('deduplicates equal tokens keeping the highest-ranked source', () {
      final candidates = detectApiSessionTokens(
        _response(json: {'token': 'same', 'access_token': 'same'}),
        receivedAt: receivedAt,
      );

      expect(candidates, hasLength(1));
      expect(candidates.single.path, 'access_token');
    });
  });

  group('cookie token detection', () {
    test('reads separate Set-Cookie headers and ignores non-token cookies', () {
      final candidates = detectApiSessionTokens(
        _response(
          headers: [
            ('set-cookie', 'theme=dark; Path=/'),
            ('Set-Cookie', 'session_id=Bearer session-value; Path=/; HttpOnly'),
            ('SET-COOKIE', 'csrf_token=ignored; Path=/'),
            ('Set-Cookie', 'jwt=jwt-value; Path=/'),
            ('Set-Cookie', 'sid="quoted-sid"; Path=/'),
            ('Set-Cookie', 'refresh_token=ignored; Path=/'),
          ],
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), [
        'jwt-value',
        'session-value',
        'quoted-sid',
      ]);
      expect(
        candidates.every(
          (candidate) => candidate.kind == ApiSessionTokenKind.cookie,
        ),
        isTrue,
      );
      expect(candidates.map((candidate) => candidate.path), [
        'jwt',
        'session_id',
        'sid',
      ]);
    });

    test('skips malformed Set-Cookie headers and missing values', () {
      final candidates = detectApiSessionTokens(
        _response(
          headers: [
            ('Set-Cookie', ''),
            ('Set-Cookie', 'session_id'),
            ('Set-Cookie', '=nameless'),
            ('Set-Cookie', 'access_token=; Path=/'),
            ('Set-Cookie', 'token=ok; Path=/'),
          ],
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), ['ok']);
    });

    test('ranks body candidates ahead of cookie candidates', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {'token': 'body-token'},
          headers: [('Set-Cookie', 'access_token=cookie-token; Path=/')],
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), [
        'body-token',
        'cookie-token',
      ]);
      expect(candidates.first.kind, ApiSessionTokenKind.body);
      expect(candidates.last.kind, ApiSessionTokenKind.cookie);
    });

    test('deduplicates equal tokens across body and cookies', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {'token': 'shared'},
          headers: [('Set-Cookie', 'access_token=shared; Path=/')],
        ),
        receivedAt: receivedAt,
      );

      expect(candidates, hasLength(1));
      expect(candidates.single.kind, ApiSessionTokenKind.body);
    });

    test('resolves Max-Age and Expires and drops deleted cookies', () {
      final candidates = detectApiSessionTokens(
        _response(
          headers: [
            (
              'Set-Cookie',
              'session_token=max-age; Max-Age=120; Expires=Wed, 01 Jan 2025 00:00:00 GMT',
            ),
            (
              'Set-Cookie',
              'access_token=expires; Expires=Mon, 01 Jun 2026 13:00:00 GMT',
            ),
            ('Set-Cookie', 'jwt=deleted; Max-Age=0; Path=/'),
            (
              'Set-Cookie',
              'auth_token=old; Expires=Mon, 01 Jun 2026 11:00:00 GMT',
            ),
            ('Set-Cookie', 'token=session-only; Path=/'),
          ],
        ),
        receivedAt: receivedAt,
      );

      final byToken = {
        for (final candidate in candidates) candidate.token: candidate,
      };
      expect(byToken.keys, containsAll(['max-age', 'expires', 'session-only']));
      expect(byToken.containsKey('deleted'), isFalse);
      expect(byToken.containsKey('old'), isFalse);

      expect(
        byToken['max-age']!.expiresAt,
        receivedAt.add(const Duration(seconds: 120)),
      );
      expect(byToken['max-age']!.expirySource, ApiSessionExpirySource.cookie);
      expect(byToken['expires']!.expiresAt, DateTime.utc(2026, 6, 1, 13));
      expect(byToken['expires']!.expirySource, ApiSessionExpirySource.cookie);
      expect(byToken['session-only']!.expiresAt, isNull);
      expect(byToken['session-only']!.expirySource, isNull);
    });

    test('detects cookies set on intermediate redirect responses', () {
      final candidates = detectApiSessionTokens(
        _response(
          headers: [('Set-Cookie', 'theme=dark; Path=/')],
          redirectSetCookies: [
            ('Set-Cookie', 'session_id=redirect-session; Path=/; HttpOnly'),
            ('Set-Cookie', 'refresh_token=ignored; Path=/'),
          ],
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), [
        'redirect-session',
      ]);
      expect(candidates.single.kind, ApiSessionTokenKind.cookie);
      expect(candidates.single.path, 'session_id');
    });

    test('keeps the final cookie ahead of an older redirect cookie', () {
      final candidates = detectApiSessionTokens(
        _response(
          headers: [('Set-Cookie', 'session_id=final; Path=/')],
          redirectSetCookies: [
            ('Set-Cookie', 'session_id=redirect-session; Path=/'),
          ],
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.map((candidate) => candidate.token), [
        'final',
        'redirect-session',
      ]);
    });

    test('maps redirect set-cookie headers from the daemon proto', () {
      final view = ApiResponseView.fromProto(
        proto.ApiSendResponse(
          status: 200,
          headers: [proto.Header(name: 'x-final', value: '1')],
          redirectSetCookies: [
            proto.Header(
              name: 'Set-Cookie',
              value: 'sid=from-redirect; Path=/',
            ),
          ],
        ),
      );

      expect(view.headers.single.key, 'x-final');
      expect(view.redirectSetCookies.single.key, 'Set-Cookie');
      expect(view.redirectSetCookies.single.value, 'sid=from-redirect; Path=/');
      expect(
        detectApiSessionTokens(view, receivedAt: receivedAt).single.token,
        'from-redirect',
      );
    });

    test('uses JWT exp before the cookie expiry', () {
      final exp = DateTime.utc(2026, 6, 1, 14);
      final jwt = _jwt({'exp': exp.millisecondsSinceEpoch ~/ 1000});
      final candidates = detectApiSessionTokens(
        _response(
          headers: [('Set-Cookie', 'session=$jwt; Max-Age=60; Path=/')],
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.single.expiresAt, exp);
      expect(candidates.single.expirySource, ApiSessionExpirySource.jwt);
    });

    test('ignores malformed Expires and keeps the cookie as session-only', () {
      final candidates = detectApiSessionTokens(
        _response(
          headers: [('Set-Cookie', 'token=value; Expires=not-a-date; Path=/')],
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.single.expiresAt, isNull);
      expect(candidates.single.expirySource, isNull);
    });
  });

  group('session origins and model', () {
    test('normalizes HTTP origins and rejects non-HTTP URLs', () {
      expect(
        apiOriginOfUrl('HTTPS://API.Example.COM:443/v1?x=1'),
        'https://api.example.com',
      );
      expect(apiOriginOfUrl('http://api.test:80/path'), 'http://api.test');
      expect(
        apiOriginOfUrl('https://api.test:8443/path'),
        'https://api.test:8443',
      );
      expect(apiOriginOfUrl('http://[::1]:8080/x'), 'http://[::1]:8080');
      expect(apiOriginOfUrl('http://[::1]/x'), 'http://[::1]');
      expect(apiOriginOfUrl('ftp://api.test/x'), isNull);
      expect(apiOriginOfUrl('api.test/path'), isNull);
      expect(apiOriginOfUrl(''), isNull);
      expect(apiOriginOfUrl(null), isNull);
    });

    test('creates a session from a candidate with canonical origins', () {
      final expires = DateTime.utc(2026, 6, 1, 13);
      final candidate = ApiSessionCandidate(
        token: 'secret-token',
        kind: ApiSessionTokenKind.body,
        path: 'data.accessToken',
        expiresAt: expires,
        expirySource: ApiSessionExpirySource.jwt,
      );
      final session = ApiSession.fromCandidate(
        collectionId: ' col_a ',
        candidate: candidate,
        originUrl: 'https://api.test/v1/login',
        allowedOrigins: const ['https://api.test:443', 'ftp://ignored'],
        createdAt: receivedAt,
      );

      expect(session.collectionId, 'col_a');
      expect(session.token, 'secret-token');
      expect(session.kind, ApiSessionTokenKind.body);
      expect(session.path, 'data.accessToken');
      expect(session.expiresAt, expires);
      expect(session.expirySource, ApiSessionExpirySource.jwt);
      expect(session.createdAt, receivedAt);
      expect(session.allowedOrigins, ['https://api.test']);
      expect(session.allowsUrl('https://API.test:443/other'), isTrue);
      expect(session.allowsUrl('http://api.test/other'), isFalse);
      expect(session.allowsUrl('https://evil.test/'), isFalse);
      expect(session.allowsUrl('not a url'), isFalse);
      expect(session.toString(), isNot(contains('secret-token')));
      expect(
        jsonEncode(session.toMetadataJson()),
        isNot(contains('secret-token')),
      );
    });

    test('metadata parsing requires valid fields', () {
      final valid = {
        'kind': 'cookie',
        'path': 'session_id',
        'created_at': '2026-06-01T12:00:00.000Z',
        'expires_at': null,
        'allowed_origins': ['https://api.test'],
      };
      final session = ApiSession.fromMetadataJson(
        'col_a',
        valid,
        token: 'token',
      );
      expect(session.kind, ApiSessionTokenKind.cookie);
      expect(session.expiresAt, isNull);
      expect(session.expirySource, isNull);

      expect(
        () => ApiSession.fromMetadataJson('col_a', {
          ...valid,
          'kind': 'other',
        }, token: 'token'),
        throwsFormatException,
      );
      expect(
        () => ApiSession.fromMetadataJson('col_a', {
          ...valid,
          'allowed_origins': ['ftp://api.test'],
        }, token: 'token'),
        throwsFormatException,
      );
      expect(
        () => ApiSession.fromMetadataJson('col_a', {
          ...valid,
          'created_at': 'not-a-date',
        }, token: 'token'),
        throwsFormatException,
      );
    });

    test('expiry is active strictly before expiresAt', () {
      final expiry = DateTime.utc(2026, 6, 1, 13);
      final session = ApiSession(
        collectionId: 'col_a',
        token: 'token',
        kind: ApiSessionTokenKind.cookie,
        path: 'session',
        allowedOrigins: const ['https://api.test'],
        expiresAt: expiry,
      );
      expect(
        session.isExpiredAt(expiry.subtract(const Duration(seconds: 1))),
        isFalse,
      );
      expect(session.isExpiredAt(expiry), isTrue);
      expect(
        session.isExpiredAt(expiry.add(const Duration(seconds: 1))),
        isTrue,
      );
    });
  });

  group('expiry resolution', () {
    test('reads JWT exp from base64url payloads with or without padding', () {
      final exp = DateTime.utc(2026, 6, 1, 15, 30);
      final seconds = exp.millisecondsSinceEpoch ~/ 1000;
      final padded = base64Url.encode(
        utf8.encode(jsonEncode({'exp': seconds, 'sub': 'user'})),
      );
      final token = 'header.$padded.signature';

      final candidates = detectApiSessionTokens(
        _response(json: {'access_token': token}),
        receivedAt: receivedAt,
      );

      expect(candidates.single.expiresAt, exp);
      expect(candidates.single.expirySource, ApiSessionExpirySource.jwt);
    });

    test('keeps malformed JWT-shaped tokens without an expiry', () {
      final candidates = detectApiSessionTokens(
        _response(json: {'token': 'not-json.not-base64.sig'}),
        receivedAt: receivedAt,
      );

      expect(candidates.single.token, 'not-json.not-base64.sig');
      expect(candidates.single.expiresAt, isNull);
      expect(candidates.single.expirySource, isNull);
    });

    test('prefers JWT exp over body expiry fields', () {
      final exp = DateTime.utc(2026, 6, 1, 16);
      final jwt = _jwt({'exp': exp.millisecondsSinceEpoch ~/ 1000});
      final candidates = detectApiSessionTokens(
        _response(json: {'access_token': jwt, 'expires_in': 60}),
        receivedAt: receivedAt,
      );

      expect(candidates.single.expiresAt, exp);
      expect(candidates.single.expirySource, ApiSessionExpirySource.jwt);
    });

    test('reads numeric, string and duration expires_in values', () {
      final cases = <Object, Duration>{
        60: const Duration(seconds: 60),
        90.5: const Duration(milliseconds: 90500),
        '120': const Duration(seconds: 120),
        '15m': const Duration(minutes: 15),
        '2h': const Duration(hours: 2),
        '1d': const Duration(days: 1),
        '45s': const Duration(seconds: 45),
      };

      for (final entry in cases.entries) {
        final candidates = detectApiSessionTokens(
          _response(json: {'access_token': 'opaque', 'expires_in': entry.key}),
          receivedAt: receivedAt,
        );
        expect(
          candidates.single.expiresAt,
          receivedAt.add(entry.value),
          reason: 'expires_in ${entry.key}',
        );
        expect(candidates.single.expirySource, ApiSessionExpirySource.body);
      }
    });

    test('reads ISO, epoch-seconds and epoch-milliseconds expires_at', () {
      final iso = detectApiSessionTokens(
        _response(
          json: {
            'access_token': 'opaque',
            'expires_at': '2026-06-01T14:00:00+02:00',
          },
        ),
        receivedAt: receivedAt,
      );
      expect(iso.single.expiresAt, DateTime.utc(2026, 6, 1, 12));
      expect(iso.single.expirySource, ApiSessionExpirySource.body);

      final target = DateTime.utc(2026, 6, 2);
      final seconds = target.millisecondsSinceEpoch ~/ 1000;
      final millis = target.millisecondsSinceEpoch;
      for (final value in <Object>[seconds, '$seconds', millis, '$millis']) {
        final candidates = detectApiSessionTokens(
          _response(json: {'access_token': 'opaque', 'expiresAt': value}),
          receivedAt: receivedAt,
        );
        expect(candidates.single.expiresAt, target, reason: 'expiresAt $value');
      }
    });

    test('falls back from invalid expires_in to expires_at', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'access_token': 'opaque',
            'expires_in': 'soon',
            'expires_at': '2026-06-01T18:00:00Z',
          },
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.single.expiresAt, DateTime.utc(2026, 6, 1, 18));
      expect(candidates.single.expirySource, ApiSessionExpirySource.body);
    });

    test('uses the enclosing parent scope for token expiry', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'expires_in': 300,
            'data': [
              {'access_token': 'nested'},
            ],
          },
        ),
        receivedAt: receivedAt,
      );

      expect(
        candidates.single.expiresAt,
        receivedAt.add(const Duration(minutes: 5)),
      );
      expect(candidates.single.expirySource, ApiSessionExpirySource.body);
    });

    test('prefers a field on the token object over the parent scope', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'expires_in': 3600,
            'items': [
              {'access_token': 'nested', 'expires_in': 60},
            ],
          },
        ),
        receivedAt: receivedAt,
      );

      expect(
        candidates.single.expiresAt,
        receivedAt.add(const Duration(seconds: 60)),
      );
    });

    test('ignores unparseable expiry metadata safely', () {
      final candidates = detectApiSessionTokens(
        _response(
          json: {
            'access_token': 'opaque',
            'expires_in': 'soon',
            'expires_at': [],
          },
        ),
        receivedAt: receivedAt,
      );

      expect(candidates.single.expiresAt, isNull);
      expect(candidates.single.expirySource, isNull);
    });
  });
}
