import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/curl_import.dart';

void main() {
  group('looksLikeCurlDocument', () {
    test('recognizes simple, prompt and multi-command cURL text', () {
      expect(
        looksLikeCurlDocument('curl https://api.example.com/users'),
        isTrue,
      );
      expect(
        looksLikeCurlDocument('\$ curl https://api.example.com/users'),
        isTrue,
      );
      expect(
        looksLikeCurlDocument('curl.exe "https://api.example.com/users"'),
        isTrue,
      );
      expect(
        looksLikeCurlDocument('''
# List users
curl https://api.example.com/users

# Create user
curl -X POST https://api.example.com/users
'''),
        isTrue,
      );
      expect(
        looksLikeCurlDocument('set -e\ncurl https://api.example.com/users'),
        isTrue,
      );
      expect(
        looksLikeCurlDocument('echo hi && curl https://api.example.com/users'),
        isTrue,
      );
    });

    test('rejects non-cURL and empty text without throwing', () {
      expect(looksLikeCurlDocument(''), isFalse);
      expect(looksLikeCurlDocument('   \n\t'), isFalse);
      expect(looksLikeCurlDocument('# just a comment'), isFalse);
      expect(looksLikeCurlDocument('{"openapi": "3.0.0"}'), isFalse);
      expect(looksLikeCurlDocument('curling is fun'), isFalse);
      expect(looksLikeCurlDocument('wget https://example.com/file'), isFalse);
      expect(looksLikeCurlDocument('curl "unterminated quote'), isTrue);
    });
  });

  group('importCurlCommands basics', () {
    test('imports a simple GET URL with default settings', () {
      final result = importCurlCommands(
        'curl https://api.example.com/users?page=2',
      );
      expect(result.requestCount, 1);
      expect(result.collection.name, defaultCurlCollectionName);
      expect(result.warnings, isEmpty);

      final request = result.collection.requests.single;
      expect(request.name, 'users');
      expect(request.spec.method, 'GET');
      expect(request.spec.url, 'https://api.example.com/users?page=2');
      expect(request.spec.headers, isEmpty);
      expect(request.spec.body.mode, ApiBodyMode.none);
      expect(request.params, isEmpty);
      expect(request.auth.type, ApiAuthType.none);
      expect(request.spec.settings.timeoutMs, 30000);
      expect(request.spec.settings.followRedirects, isTrue);
      expect(request.spec.settings.maxRedirects, 5);
      expect(request.spec.settings.verifyTls, isTrue);
      expect(request.spec.settings.cookies, isTrue);
      expect(request.spec.settings.httpVersion, 'auto');
    });

    test('supports custom fallback collection names', () {
      final named = importCurlCommands(
        'curl https://api.example.com/users',
        fallbackName: '  My cURL collection  ',
      );
      expect(named.collection.name, 'My cURL collection');

      final blank = importCurlCommands(
        'curl https://api.example.com/users',
        fallbackName: '   ',
      );
      expect(blank.collection.name, defaultCurlCollectionName);
      expect(defaultCurlCollectionName, 'Imported cURL requests');
    });

    test('CurlImportResult defaults warnings to an empty list', () {
      final result = CurlImportResult(collection: ApiCollection());
      expect(result.warnings, isEmpty);
      expect(result.requestCount, 0);
    });

    test('strips \$ prompts, supports curl.exe and reads unquoted queries', () {
      final result = importCurlCommands(r'''
$ curl.exe "https://api.example.com/items?a=1&b=2"
''');
      final request = result.collection.requests.single;
      expect(request.spec.method, 'GET');
      expect(request.spec.url, 'https://api.example.com/items?a=1&b=2');
      expect(request.name, 'items');
      expect(result.warnings, isEmpty);
    });

    test('keeps unquoted ampersands inside bare URLs', () {
      final result = importCurlCommands(
        'curl https://api.example.com/items?a=1&b=2',
      );
      final request = result.collection.requests.single;
      expect(request.spec.url, 'https://api.example.com/items?a=1&b=2');
      expect(request.name, 'items');
    });

    test('allows template URLs with {{variables}}', () {
      final result = importCurlCommands('''
curl '{{baseUrl}}/users'
curl 'https://{{host}}/things'
''');
      expect(result.requestCount, 2);
      final requests = result.collection.requests.toList();
      expect(requests[0].spec.url, '{{baseUrl}}/users');
      expect(requests[0].name, 'users');
      expect(requests[1].spec.url, 'https://{{host}}/things');
      expect(requests[1].name, 'things');
      expect(result.warnings, isEmpty);
    });

    test(
      'uses host or Request N when the URL has no readable last segment',
      () {
        final result = importCurlCommands('''
curl https://api.example.com/
curl '{{baseUrl}}'
''');
        final requests = result.collection.requests.toList();
        expect(requests[0].name, 'api.example.com');
        expect(requests[1].name, 'Request 2');
      },
    );

    test('handles -- separator before positional URLs', () {
      final result = importCurlCommands(
        'curl -X GET -- https://api.example.com/after',
      );
      final request = result.collection.requests.single;
      expect(request.spec.method, 'GET');
      expect(request.spec.url, 'https://api.example.com/after');
      expect(request.name, 'after');
      expect(result.warnings, isEmpty);
    });
  });

  group('bodies and headers', () {
    test('parses POST JSON with headers and body', () {
      final result = importCurlCommands(r'''
curl -X POST 'https://api.example.com/users' \
  -H 'Content-Type: application/json' \
  -H "X-Trace: abc" \
  -d '{"name":"Ada","active":true}'
''');
      expect(result.warnings, isEmpty);
      final request = result.collection.requests.single;
      expect(request.name, 'users');
      expect(request.spec.method, 'POST');
      expect(request.spec.url, 'https://api.example.com/users');
      expect(
        request.spec.headers.map((header) => '${header.key}:${header.value}'),
        ['Content-Type:application/json', 'X-Trace:abc'],
      );
      expect(request.spec.headers.every((header) => header.enabled), isTrue);
      expect(request.spec.body.mode, ApiBodyMode.json);
      expect(request.spec.body.text, '{"name":"Ada","active":true}');
    });

    test('infers JSON mode from content type or valid JSON body', () {
      final validJson = importCurlCommands(
        '''curl https://api.example.com/a -d '{"x":1}' ''',
      );
      expect(
        validJson.collection.requests.single.spec.body.mode,
        ApiBodyMode.json,
      );

      final invalidJson = importCurlCommands(
        '''curl https://api.example.com/a -d '{not valid' ''',
      );
      expect(
        invalidJson.collection.requests.single.spec.body.mode,
        ApiBodyMode.raw,
      );

      final typedJson = importCurlCommands(
        '''curl https://api.example.com/a -H 'Content-Type: application/json' -d 'not-json' ''',
      );
      expect(
        typedJson.collection.requests.single.spec.body.mode,
        ApiBodyMode.json,
      );

      final plain = importCurlCommands(
        '''curl https://api.example.com/a -d 'hello world' ''',
      );
      expect(plain.collection.requests.single.spec.body.mode, ApiBodyMode.raw);
    });

    test('joins multiple -d values with &', () {
      final result = importCurlCommands(
        "curl https://api.example.com/form -d 'a=1' -d 'b=two' -d raw",
      );
      final request = result.collection.requests.single;
      expect(request.spec.method, 'POST');
      expect(request.spec.body.mode, ApiBodyMode.raw);
      expect(request.spec.body.text, 'a=1&b=two&raw');
      expect(request.spec.headers, isEmpty);
    });

    test('-G moves body data into the query and uses GET', () {
      final result = importCurlCommands(
        "curl -G 'https://api.example.com/search?lang=en' -d 'q=dart' -d 'page=2'",
      );
      final request = result.collection.requests.single;
      expect(request.spec.method, 'GET');
      expect(
        request.spec.url,
        'https://api.example.com/search?lang=en&q=dart&page=2',
      );
      expect(request.spec.body.mode, ApiBodyMode.none);
      expect(request.params, isEmpty);
    });

    test('-G respects an explicit method', () {
      final result = importCurlCommands(
        "curl -G -X POST https://api.example.com/search -d 'q=dart'",
      );
      final request = result.collection.requests.single;
      expect(request.spec.method, 'POST');
      expect(request.spec.url, 'https://api.example.com/search?q=dart');
      expect(request.spec.body.mode, ApiBodyMode.none);
    });

    test('--json adds JSON body, Content-Type and Accept when absent', () {
      final result = importCurlCommands(
        '''curl --json '{"hello":"world"}' https://api.example.com/things''',
      );
      final request = result.collection.requests.single;
      expect(request.spec.method, 'POST');
      expect(request.spec.body.mode, ApiBodyMode.json);
      expect(request.spec.body.text, '{"hello":"world"}');
      final headers = {
        for (final header in request.spec.headers) header.key: header.value,
      };
      expect(headers['Content-Type'], 'application/json');
      expect(headers['Accept'], 'application/json');
    });

    test('--json preserves explicitly supplied Content-Type and Accept', () {
      final result = importCurlCommands(
        '''curl --json '{}' -H 'Content-Type: application/vnd.api+json' -H 'Accept: application/vnd.api+json' https://api.example.com/things''',
      );
      final headers = result.collection.requests.single.spec.headers;
      expect(headers.length, 2);
      expect(
        headers.firstWhere((h) => h.key == 'Content-Type').value,
        'application/vnd.api+json',
      );
      expect(
        headers.firstWhere((h) => h.key == 'Accept').value,
        'application/vnd.api+json',
      );
    });

    test('--data-urlencode encodes values appropriately', () {
      final result = importCurlCommands(
        "curl https://api.example.com/search "
        "--data-urlencode 'name=Ada Lovelace' "
        "--data-urlencode 'greeting=hello world' "
        "--data-urlencode '=raw value'",
      );
      final request = result.collection.requests.single;
      expect(
        request.spec.body.text,
        'name=Ada%20Lovelace&greeting=hello%20world&raw%20value',
      );
      expect(request.spec.method, 'POST');
      expect(request.spec.body.mode, ApiBodyMode.raw);
    });

    test('parses quoted header values and skips framing headers', () {
      final result = importCurlCommands(
        r'''curl "https://api.example.com/echo" \
  -H "X-Quote: say \"hi\"" \
  -H 'Accept: */*' \
  -H 'Host: evil.test' \
  -H 'Content-Length: 99' \
  -H 'Connection: close' \
  -H 'Transfer-Encoding: chunked' \
  -H 'Keep-Alive: timeout=5' \
  -H 'Upgrade: websocket' \
  -H 'TE: trailers' \
  -H 'Trailer: Expires' \
  -H 'X-Keep: yes' ''',
      );
      final headers = result.collection.requests.single.spec.headers;
      expect(headers.map((header) => header.key), [
        'X-Quote',
        'Accept',
        'X-Keep',
      ]);
      expect(headers[0].value, 'say "hi"');
      expect(headers[1].value, '*/*');
      expect(headers[2].value, 'yes');
    });

    test('maps user-agent, referer and --compressed to headers', () {
      final result = importCurlCommands(
        "curl --compressed -A 'CurlAgent/2.0' -e 'https://ref.test/page' https://api.example.com/",
      );
      final headers = {
        for (final header in result.collection.requests.single.spec.headers)
          header.key: header.value,
      };
      expect(headers['User-Agent'], 'CurlAgent/2.0');
      expect(headers['Referer'], 'https://ref.test/page');
      expect(headers['Accept-Encoding'], 'gzip, deflate, br');
    });

    test(
      'reads data from @file, data-raw literal @, and warns on missing files',
      () {
        final temp = Directory.systemTemp.createTempSync('curl_import_test_');
        addTearDown(() {
          if (temp.existsSync()) temp.deleteSync(recursive: true);
        });
        final file = File('${temp.path}/payload.json')
          ..writeAsStringSync('{"from":"file"}');

        final fromFile = importCurlCommands(
          'curl -d @${file.path} https://api.example.com/upload',
        );
        expect(fromFile.warnings, isEmpty);
        final fileRequest = fromFile.collection.requests.single;
        expect(fileRequest.spec.method, 'POST');
        expect(fileRequest.spec.body.mode, ApiBodyMode.json);
        expect(fileRequest.spec.body.text, '{"from":"file"}');

        final raw = importCurlCommands(
          "curl --data-raw '@literal' https://api.example.com/upload",
        );
        expect(raw.collection.requests.single.spec.body.text, '@literal');

        final missing = importCurlCommands(
          'curl -d @${temp.path}/missing.json https://api.example.com/upload',
        );
        expect(missing.collection.requests.single.spec.method, 'POST');
        expect(
          missing.collection.requests.single.spec.body.mode,
          ApiBodyMode.none,
        );
        expect(
          missing.warnings.any(
            (warning) =>
                warning.contains('missing.json') &&
                warning.contains('not found'),
          ),
          isTrue,
        );

        final stdin = importCurlCommands(
          'curl -d @- https://api.example.com/upload',
        );
        expect(
          stdin.collection.requests.single.spec.body.mode,
          ApiBodyMode.none,
        );
        expect(
          stdin.warnings.any((warning) => warning.contains('stdin')),
          isTrue,
        );
      },
    );

    test('skips data files larger than 5 MB with a warning', () {
      final temp = Directory.systemTemp.createTempSync('curl_import_size_');
      addTearDown(() {
        if (temp.existsSync()) temp.deleteSync(recursive: true);
      });
      final big = File('${temp.path}/big.txt');
      final handle = big.openSync(mode: FileMode.write);
      try {
        handle.truncateSync(5 * 1024 * 1024 + 1);
      } finally {
        handle.closeSync();
      }

      final result = importCurlCommands(
        'curl -d @${big.path} https://api.example.com/upload',
      );
      expect(
        result.collection.requests.single.spec.body.mode,
        ApiBodyMode.none,
      );
      expect(
        result.warnings.any((warning) => warning.contains('5 MB')),
        isTrue,
      );
    });

    test('parses multipart -F text/file fields and --form-string', () {
      final temp = Directory.systemTemp.createTempSync('curl_import_form_');
      addTearDown(() {
        if (temp.existsSync()) temp.deleteSync(recursive: true);
      });
      final avatar = File('${temp.path}/avatar.png')
        ..writeAsStringSync('fake image');
      final doc = File('${temp.path}/doc.txt')..writeAsStringSync('hello');

      final result = importCurlCommands(
        "curl -X POST https://api.example.com/upload "
        "-F 'title=Hello' "
        "-F 'avatar=@${avatar.path};type=image/png;filename=\"me.png\"' "
        "-F 'doc=<${doc.path}' "
        "-F 'raw=@not-read.txt' "
        "--form-string 'literal=@still-literal'",
      );
      expect(result.warnings, isEmpty);
      final request = result.collection.requests.single;
      expect(request.spec.method, 'POST');
      expect(request.spec.body.mode, ApiBodyMode.multipart);
      final fields = request.spec.body.multipart;
      expect(fields.length, 5);

      expect(fields[0].name, 'title');
      expect(fields[0].isFile, isFalse);
      expect(fields[0].value, 'Hello');

      expect(fields[1].name, 'avatar');
      expect(fields[1].isFile, isTrue);
      expect(fields[1].path, avatar.path);
      expect(fields[1].contentType, 'image/png');
      expect(fields[1].filename, 'me.png');

      expect(fields[2].name, 'doc');
      expect(fields[2].isFile, isTrue);
      expect(fields[2].path, doc.path);
      expect(fields[2].contentType, '');
      expect(fields[2].filename, '');

      expect(fields[3].name, 'raw');
      expect(fields[3].isFile, isTrue);
      expect(fields[3].path, 'not-read.txt');

      expect(fields[4].name, 'literal');
      expect(fields[4].isFile, isFalse);
      expect(fields[4].value, '@still-literal');
    });
  });

  group('auth, cookies and settings', () {
    test('maps -u/--user to basic auth with warning for missing password', () {
      final basic = importCurlCommands(
        "curl -u 'alice:s3cret' https://api.example.com/private",
      );
      final auth = basic.collection.requests.single.auth;
      expect(auth.type, ApiAuthType.basic);
      expect(auth.username, 'alice');
      expect(auth.password, 's3cret');
      expect(basic.warnings, isEmpty);

      final attached = importCurlCommands(
        'curl -ubob:hunter2 https://api.example.com/private',
      );
      final attachedAuth = attached.collection.requests.single.auth;
      expect(attachedAuth.type, ApiAuthType.basic);
      expect(attachedAuth.username, 'bob');
      expect(attachedAuth.password, 'hunter2');

      final noPassword = importCurlCommands(
        'curl -u alice https://api.example.com/private',
      );
      final noPasswordAuth = noPassword.collection.requests.single.auth;
      expect(noPasswordAuth.type, ApiAuthType.basic);
      expect(noPasswordAuth.username, 'alice');
      expect(noPasswordAuth.password, '');
      expect(
        noPassword.warnings.any((warning) => warning.contains('no password')),
        isTrue,
      );
    });

    test('maps --oauth2-bearer and --bearer to bearer auth', () {
      final oauth = importCurlCommands(
        'curl --oauth2-bearer tok-1 https://api.example.com/private',
      );
      expect(oauth.collection.requests.single.auth.type, ApiAuthType.bearer);
      expect(oauth.collection.requests.single.auth.token, 'tok-1');

      final bearer = importCurlCommands(
        'curl --bearer tok-2 https://api.example.com/private',
      );
      expect(bearer.collection.requests.single.auth.type, ApiAuthType.bearer);
      expect(bearer.collection.requests.single.auth.token, 'tok-2');
    });

    test('maps -b/--cookie to a Cookie header unless one is present', () {
      final cookies = importCurlCommands(
        "curl -b 'session=abc' -b 'theme=dark' https://api.example.com/",
      );
      final cookieHeader = cookies.collection.requests.single.spec.headers
          .singleWhere((header) => header.key == 'Cookie');
      expect(cookieHeader.value, 'session=abc; theme=dark');
      expect(cookieHeader.enabled, isTrue);

      final explicit = importCurlCommands(
        "curl -H 'Cookie: a=1' -b 'b=2' https://api.example.com/",
      );
      final explicitHeaders = explicit.collection.requests.single.spec.headers
          .where((header) => header.key == 'Cookie')
          .toList();
      expect(explicitHeaders.length, 1);
      expect(explicitHeaders.single.value, 'a=1');

      final file = importCurlCommands(
        'curl -b cookies.txt https://api.example.com/',
      );
      expect(file.collection.requests.single.spec.headers, isEmpty);
      expect(
        file.warnings.any(
          (warning) =>
              warning.contains('cookies.txt') && warning.contains('cookie'),
        ),
        isTrue,
      );
    });

    test('maps -k, -L, --max-redirs and --max-time to request settings', () {
      final result = importCurlCommands(
        'curl -k -L --max-redirs 10 --max-time 2.5 --http2 https://api.example.com/secure',
      );
      final settings = result.collection.requests.single.spec.settings;
      expect(settings.verifyTls, isFalse);
      expect(settings.followRedirects, isTrue);
      expect(settings.maxRedirects, 10);
      expect(settings.timeoutMs, 2500);
      expect(settings.httpVersion, 'h2');

      final invalid = importCurlCommands(
        'curl --max-redirs nope --max-time nope https://api.example.com/',
      );
      final defaults = invalid.collection.requests.single.spec.settings;
      expect(defaults.maxRedirects, 5);
      expect(defaults.timeoutMs, 30000);
      expect(
        invalid.warnings.where((warning) => warning.contains('max-redirs')),
        isNotEmpty,
      );
      expect(
        invalid.warnings.where((warning) => warning.contains('max-time')),
        isNotEmpty,
      );
    });

    test('uppercases explicit methods and infers HEAD from -I', () {
      final patch = importCurlCommands(
        'curl -X patch https://api.example.com/items/1',
      );
      expect(patch.collection.requests.single.spec.method, 'PATCH');

      final delete = importCurlCommands(
        'curl --request delete https://api.example.com/items/1',
      );
      expect(delete.collection.requests.single.spec.method, 'DELETE');

      final head = importCurlCommands('curl -I https://api.example.com/status');
      expect(head.collection.requests.single.spec.method, 'HEAD');

      final headFlag = importCurlCommands(
        'curl --head https://api.example.com/status',
      );
      expect(headFlag.collection.requests.single.spec.method, 'HEAD');
    });
  });

  group('multi-command scripts and naming', () {
    test('parses line continuations, prompts and multiline quoted bodies', () {
      final result = importCurlCommands(r'''
$ # Fetch user
$ curl -X PUT 'https://api.example.com/users/42' \
    -H 'Content-Type: application/json' \
    -d '{
      "name": "Grace",
      "active": true
    }'
''');
      expect(result.warnings, isEmpty);
      final request = result.collection.requests.single;
      expect(request.name, 'Fetch user');
      expect(request.spec.method, 'PUT');
      expect(request.spec.url, 'https://api.example.com/users/42');
      expect(request.spec.headers.single.key, 'Content-Type');
      expect(request.spec.body.mode, ApiBodyMode.json);
      expect(request.spec.body.text, contains('"Grace"'));
      expect(request.spec.body.text, contains('"active": true'));
    });

    test('uses comment lines directly preceding commands as names', () {
      final result = importCurlCommands('''
# List users
curl https://api.example.com/users

# Create user
curl -X POST https://api.example.com/users -H 'Content-Type: application/json' -d '{"name":"Ada"}'
''');
      final requests = result.collection.requests.toList();
      expect(requests.length, 2);
      expect(requests[0].name, 'List users');
      expect(requests[0].spec.method, 'GET');
      expect(requests[1].name, 'Create user');
      expect(requests[1].spec.method, 'POST');
      expect(result.warnings, isEmpty);
    });

    test('does not use detached comments or non-command comments as names', () {
      final detached = importCurlCommands('''
# Detached comment

curl https://api.example.com/items
''');
      expect(detached.collection.requests.single.name, 'items');

      final separated = importCurlCommands('''
# Echo comment
echo hello
curl https://api.example.com/items
''');
      expect(separated.collection.requests.single.name, 'items');
    });

    test('ignores non-curl shell lines and splits chained commands', () {
      final result = importCurlCommands('''
set -e
# First
curl https://api.example.com/first
echo done
curl https://api.example.com/second && curl -X DELETE https://api.example.com/third; echo bye
''');
      final requests = result.collection.requests.toList();
      expect(requests.length, 3);
      expect(requests[0].name, 'First');
      expect(requests[1].name, 'second');
      expect(requests[1].spec.method, 'GET');
      expect(requests[2].name, 'third');
      expect(requests[2].spec.method, 'DELETE');
      expect(result.warnings, isEmpty);
    });

    test('creates one request per bare URL sharing options', () {
      final result = importCurlCommands(
        "curl -H 'X-Shared: yes' https://api.example.com/users https://api.example.com/posts",
      );
      final requests = result.collection.requests.toList();
      expect(requests.length, 2);
      expect(requests[0].name, 'users');
      expect(requests[1].name, 'posts');
      for (final request in requests) {
        expect(request.spec.headers.single.key, 'X-Shared');
        expect(request.spec.headers.single.value, 'yes');
      }
      requests[0].spec.headers.single.value = 'changed';
      expect(requests[1].spec.headers.single.value, 'yes');
    });

    test('supports repeated --url options', () {
      final result = importCurlCommands(
        'curl -X DELETE --url https://api.example.com/one --url https://api.example.com/two',
      );
      final requests = result.collection.requests.toList();
      expect(requests.length, 2);
      expect(requests[0].name, 'one');
      expect(requests[1].name, 'two');
      expect(requests[0].spec.method, 'DELETE');
      expect(requests[1].spec.method, 'DELETE');
    });

    test('skips commands without URLs or with unsupported schemes', () {
      final result = importCurlCommands('''
curl -X POST
curl ftp://example.com/file
curl '{{baseUrl}}/users'
''');
      expect(result.requestCount, 1);
      expect(result.collection.requests.single.name, 'users');
      expect(
        result.warnings.any(
          (warning) =>
              warning.contains('no URL') || warning.contains('with no URL'),
        ),
        isTrue,
      );
      expect(
        result.warnings.any(
          (warning) =>
              warning.contains('ftp://example.com/file') &&
              warning.contains('unsupported'),
        ),
        isTrue,
      );
    });

    test('handles unknown flags and consumes common ignored option values', () {
      final result = importCurlCommands(r'''
curl --totally-unknown --output /tmp/out.json --proxy http://localhost:8080 \
  --resolve api.example.com:443:127.0.0.1 --cacert ca.pem --cert client.pem \
  --key key.pem -w '%{http_code}' --connect-timeout 5 --max-time 10 --retry 2 \
  --bogus=1 -o ignored.txt -x http://proxy:3128 \
  https://api.example.com/data
''');
      expect(result.requestCount, 1);
      final request = result.collection.requests.single;
      expect(request.spec.method, 'GET');
      expect(request.spec.url, 'https://api.example.com/data');
      expect(request.spec.body.mode, ApiBodyMode.none);
      expect(request.spec.settings.timeoutMs, 10000);
      expect(
        result.warnings.any((warning) => warning.contains('--totally-unknown')),
        isTrue,
      );
      expect(
        result.warnings.any((warning) => warning.contains('--bogus')),
        isTrue,
      );
      expect(result.warnings.length, 2);
    });

    test('warns on unknown short flags and missing option values', () {
      final result = importCurlCommands(
        'curl https://api.example.com/ --header',
      );
      expect(
        result.warnings.any((warning) => warning.contains('missing')),
        isTrue,
      );

      final unknown = importCurlCommands('curl -W https://api.example.com/');
      expect(
        unknown.collection.requests.single.spec.url,
        'https://api.example.com/',
      );
      expect(unknown.warnings.any((warning) => warning.contains('-W')), isTrue);
    });
  });

  group('format errors', () {
    test('throws FormatException for empty input', () {
      expect(
        () => importCurlCommands(''),
        throwsA(
          isA<FormatException>().having(
            (error) => error.message.toLowerCase(),
            'message',
            contains('empty'),
          ),
        ),
      );
      expect(
        () => importCurlCommands('  \n\t '),
        throwsA(isA<FormatException>()),
      );
    });

    test('throws FormatException when no request can be parsed', () {
      for (final source in [
        'hello world',
        '# just a comment',
        'curl -X POST',
        'curl ftp://example.com/file',
      ]) {
        expect(
          () => importCurlCommands(source),
          throwsA(isA<FormatException>()),
          reason: 'source: $source',
        );
      }
    });
  });
}
