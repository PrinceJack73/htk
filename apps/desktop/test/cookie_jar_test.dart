import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/auth/cookie_jar.dart';

void main() {
  group('JarCookie JSON', () {
    test('round-trips every field with an ISO expiry', () {
      final cookie = JarCookie(
        host: 'api.example.com',
        name: 'sid',
        value: 'abc',
        path: '/app',
        domain: '.example.com',
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
        expires: DateTime.utc(2026, 12, 31, 23, 59),
      );
      final parsed = JarCookie.fromJson(cookie.toJson());
      expect(parsed.host, 'api.example.com');
      expect(parsed.name, 'sid');
      expect(parsed.value, 'abc');
      expect(parsed.path, '/app');
      expect(parsed.domain, '.example.com');
      expect(parsed.secure, isTrue);
      expect(parsed.httpOnly, isTrue);
      expect(parsed.sameSite, 'Lax');
      expect(parsed.expires, DateTime.utc(2026, 12, 31, 23, 59));
      expect(parsed.attributes, contains('Secure'));
    });

    test('accepts epoch milliseconds and snake_case flags', () {
      final parsed = JarCookie.fromJson({
        'host': 'api.example.com',
        'name': 'session',
        'http_only': true,
        'expires': 1767225540000,
      });
      expect(parsed.httpOnly, isTrue);
      expect(
        parsed.expires,
        DateTime.fromMillisecondsSinceEpoch(1767225540000, isUtc: true),
      );
    });

    test('a blank or unreadable expiry becomes a session cookie', () {
      expect(parseCookieExpiry(''), isNull);
      expect(parseCookieExpiry('not a date'), isNull);
      expect(
        JarCookie.fromJson({
          'host': 'a.test',
          'name': 'x',
          'expires': 'tomorrow',
        }).expires,
        isNull,
      );
    });
  });

  group('CookieJarStore', () {
    test('saves and loads cookies at an injected path', () async {
      final dir = await Directory.systemTemp.createTemp('htk-cookies-');
      addTearDown(() => dir.delete(recursive: true));
      final store = CookieJarStore(path: '${dir.path}/cookies.json');
      await store.save([
        JarCookie(
          host: 'api.example.com',
          name: 'sid',
          value: 'abc',
          path: '/',
          secure: true,
        ),
        JarCookie(host: 'other.test', name: 'theme', value: 'dark'),
      ]);

      final loaded = await store.load();
      expect(loaded, hasLength(2));
      expect(loaded.first.name, 'sid');
      expect(loaded.first.secure, isTrue);
      expect(loaded.last.host, 'other.test');
      expect(
        File('${dir.path}/cookies.json.tmp').existsSync(),
        isFalse,
        reason: 'the temporary file is renamed into place',
      );
    });

    test('tolerates missing and malformed files', () async {
      final dir = await Directory.systemTemp.createTemp('htk-cookies-');
      addTearDown(() => dir.delete(recursive: true));
      final store = CookieJarStore(path: '${dir.path}/missing.json');
      expect(await store.load(), isEmpty);

      File(store.path).writeAsStringSync('not json');
      expect(await store.load(), isEmpty);

      File(store.path).writeAsStringSync('{"cookies": "nope"}');
      expect(await store.load(), isEmpty);
    });
  });

  group('requesting active cookies', () {
    test(
      'matches host suffixes, drops expired cookies and builds a header',
      () {
        final now = DateTime.utc(2026, 1, 1, 12);
        final cookies = [
          JarCookie(
            host: 'api.example.com',
            name: 'sid',
            value: 'abc',
            path: '/app',
            expires: now.add(const Duration(hours: 1)),
          ),
          JarCookie(
            host: 'api.example.com',
            name: 'theme',
            value: 'dark',
            domain: '.example.com',
            path: '/',
          ),
          JarCookie(
            host: 'api.example.com',
            name: 'old',
            value: 'gone',
            expires: now.subtract(const Duration(minutes: 1)),
          ),
          JarCookie(host: 'other.test', name: 'nope', value: '1'),
        ];

        final active = activeJarCookies(
          cookies,
          'api.example.com',
          clock: () => now,
        );
        expect(active.map((cookie) => cookie.name), ['sid', 'theme']);
        expect(cookieHeaderValue(active), 'sid=abc; theme=dark');
        expect(
          activeJarCookies(
            cookies,
            'deep.api.example.com',
            clock: () => now,
          ).map((cookie) => cookie.name),
          ['theme'],
          reason: 'only the Domain cookie applies to a subdomain',
        );
      },
    );

    test('the API bridge only fills a missing Cookie header', () {
      final cookies = [
        JarCookie(host: 'api.example.com', name: 'sid', value: 'abc'),
      ];
      final filled = withJarCookieHeader(const {}, 'api.example.com', cookies);
      expect(filled['Cookie'], 'sid=abc');

      final existing = withJarCookieHeader(
        const {'cookie': 'manual=1'},
        'api.example.com',
        cookies,
      );
      expect(existing['cookie'], 'manual=1');
      expect(existing.length, 1);
    });
  });

  group('imports', () {
    test('request Cookie values become host-only cookies', () {
      final imported = jarCookiesFromRequest('api.example.com', {
        'Cookie': 'theme=dark; sid=1',
      });
      expect(imported, hasLength(2));
      expect(imported.first.name, 'theme');
      expect(imported.first.value, 'dark');
      expect(imported.first.host, 'api.example.com');
      expect(imported.first.domain, isEmpty);
      expect(imported.first.expires, isNull);
    });

    test('response Set-Cookie attributes and Max-Age are preserved', () {
      final now = DateTime.utc(2026, 1, 1, 12);
      final imported = jarCookiesFromResponse('api.example.com', {
        'Set-Cookie':
            'sid=abc; Path=/app; Domain=.example.com; Secure; HttpOnly; '
            'SameSite=Lax; Max-Age=60',
      }, clock: () => now);
      expect(imported, hasLength(1));
      final cookie = imported.single;
      expect(cookie.name, 'sid');
      expect(cookie.value, 'abc');
      expect(cookie.path, '/app');
      expect(cookie.domain, '.example.com');
      expect(cookie.secure, isTrue);
      expect(cookie.httpOnly, isTrue);
      expect(cookie.sameSite, 'Lax');
      expect(cookie.expires, now.add(const Duration(seconds: 60)));
    });

    test('upsert replaces the same host/domain/path/name', () {
      final first = JarCookie(
        host: 'api.example.com',
        name: 'sid',
        value: 'old',
      );
      final replacement = first.copyWith(value: 'new');
      final next = upsertJarCookies([first], [replacement]);
      expect(next, hasLength(1));
      expect(next.single.value, 'new');
    });
  });
}
