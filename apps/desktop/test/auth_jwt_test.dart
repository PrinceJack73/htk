import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/auth/cookies.dart';
import 'package:htk_desktop/src/auth/jwt.dart';

String _b64(Map<String, dynamic> value) =>
    base64Url.encode(utf8.encode(jsonEncode(value))).replaceAll('=', '');

String _token({
  int? exp,
  int? nbf,
  List<String>? audience,
  String scope = 'read write',
}) {
  final header = _b64({'alg': 'HS256', 'typ': 'JWT'});
  final payload = _b64({
    'iss': 'https://auth.test',
    'sub': 'user-1',
    'aud': audience ?? 'api',
    'scope': scope,
    'jti': 'jty-1',
    'exp': ?exp,
    'nbf': ?nbf,
  });
  return '$header.$payload.signature';
}

void main() {
  group('JWT', () {
    test('decodes claims and validity', () {
      final now = DateTime.utc(2026, 12, 1, 12);
      final token = parseJwt(
        'Bearer ${_token(exp: now.add(const Duration(hours: 1)).millisecondsSinceEpoch ~/ 1000)}',
      );
      expect(token, isNotNull);
      expect(token!.algorithm, 'HS256');
      expect(token.issuer, 'https://auth.test');
      expect(token.subject, 'user-1');
      expect(token.audience, ['api']);
      expect(token.scopes, ['read', 'write']);
      expect(token.expiryLabel(now), contains('expires in 1h'));
      expect(token.validityAt(now), JwtValidity.valid);
    });

    test('reports expired and not-yet-valid tokens', () {
      final now = DateTime.utc(2026, 12, 1, 12);
      final expired = parseJwt(
        _token(
          exp:
              now.subtract(const Duration(minutes: 2)).millisecondsSinceEpoch ~/
              1000,
        ),
      );
      expect(expired!.validityAt(now), JwtValidity.expired);
      expect(expired.expiryLabel(now), contains('expired'));

      final future = parseJwt(
        _token(
          nbf:
              now.add(const Duration(minutes: 5)).millisecondsSinceEpoch ~/
              1000,
        ),
      );
      expect(future!.validityAt(now), JwtValidity.notYetValid);
    });

    test('finds tokens in Authorization, token headers and cookies', () {
      final raw = _token();
      expect(jwtFromHeaders({'Authorization': 'Bearer $raw'}), isNotNull);
      expect(jwtFromHeaders({'x-access-token': raw}), isNotNull);
      expect(jwtFromHeaders({'cookie': 'sid=1; access=$raw'}), isNotNull);
      expect(jwtFromHeaders({'authorization': 'Bearer opaque'}), isNull);
    });

    test('rejects malformed tokens', () {
      expect(parseJwt('not-a-jwt'), isNull);
      expect(parseJwt('a.b.c'), isNull);
      expect(parseJwt(''), isNull);
    });
  });

  group('cookies', () {
    test('parses request cookies', () {
      final cookies = requestCookies({'Cookie': 'sid=abc; theme=dark'});
      expect(cookies.map((cookie) => cookie.name), ['sid', 'theme']);
      expect(cookies.first.value, 'abc');
    });

    test('parses response attributes', () {
      final cookies = responseCookies({
        'Set-Cookie':
            'sid=abc; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=60',
      });
      final cookie = cookies.single;
      expect(cookie.name, 'sid');
      expect(cookie.secure, isTrue);
      expect(cookie.httpOnly, isTrue);
      expect(cookie.sameSite, 'Lax');
      expect(cookie.path, '/');
      expect(cookie.maxAge, 60);
      expect(cookie.flags, contains('Secure'));
    });
  });
}
