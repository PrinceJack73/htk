import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/bruno_import.dart';

void main() {
  group('classic .bru request files', () {
    test('imports GET with query, path params, headers and meta name', () {
      const source = '''
meta {
  name: Get user posts
  type: http
  seq: 1
}

get {
  url: https://api.example.com/users/:userId/posts/{postId}
  body: none
  auth: none
}

params:path {
  userId: 42
  postId: 7
}

params:query {
  page: 2
  filter: active
}

headers {
  # A comment
  Accept: application/json
  Host: api.example.com
  Content-Length: 12
  X-Custom: value:with:colons
}
''';
      final result = importBrunoRequest(source);
      expect(result.warnings, isEmpty);
      expect(result.requestCount, 1);
      expect(result.collection.name, defaultBrunoCollectionName);

      final request = result.collection.requests.single;
      expect(request.name, 'Get user posts');
      expect(request.spec.method, 'GET');
      expect(request.spec.url, 'https://api.example.com/users/42/posts/7');
      expect(request.spec.body.mode, ApiBodyMode.none);
      expect(request.auth.type, ApiAuthType.none);

      expect(request.params.map((p) => p.key), ['page', 'filter']);
      expect(request.params.map((p) => p.value), ['2', 'active']);
      expect(request.params.every((p) => p.enabled), isTrue);

      expect(request.spec.headers.map((h) => '${h.key}:${h.value}'), [
        'Accept:application/json',
        'X-Custom:value:with:colons',
      ]);
    });

    test('tolerates CRLF, indentation, comments and empty path values', () {
      const source =
          '\r\n  meta {\r\n    name: Tolerant\r\n  }\r\n'
          '  get {\r\n'
          '    // url comment\r\n'
          '    url: https://api.example.com/items/:id/:missing\r\n'
          '    body: none\r\n'
          '    auth: none\r\n'
          '  }\r\n'
          '  params:path {\r\n'
          '    id: 9\r\n'
          '    missing:\r\n'
          '  }\r\n';
      final request = importBrunoRequest(
        source,
        fallbackName: '  My Collection  ',
      );
      expect(request.collection.name, 'My Collection');
      final imported = request.collection.requests.single;
      expect(imported.name, 'Tolerant');
      expect(imported.spec.url, 'https://api.example.com/items/9/:missing');
    });

    test('imports POST JSON with raw body text and inline query', () {
      const source = '''
meta {
  name: Create user
}

post {
  url: https://api.example.com/users?source=cli
  body: json
  auth: none
}

headers {
  Content-Type: application/json
}

body:json {
  {
    "name": "Ada",
    "active": true
  }
}
''';
      final result = importBrunoRequest(source);
      final request = result.collection.requests.single;
      expect(request.name, 'Create user');
      expect(request.spec.method, 'POST');
      expect(request.spec.url, 'https://api.example.com/users');
      expect(request.params.single.key, 'source');
      expect(request.params.single.value, 'cli');
      expect(request.spec.body.mode, ApiBodyMode.json);
      final decoded = jsonDecode(request.spec.body.text) as Map;
      expect(decoded['name'], 'Ada');
      expect(decoded['active'], true);
    });

    test('imports multipart form fields and files', () {
      const source = '''
post {
  url: https://api.example.com/upload
  body: multipart-form
  auth: none
}

body:multipart-form {
  title: Hello world
  avatar: @file(/tmp/avatar.png) ;type=image/png
  report: @file(~/docs/report.pdf) ;type=application/pdf ;filename=annual.pdf
}
''';
      final request = importBrunoRequest(source).collection.requests.single;
      expect(request.spec.body.mode, ApiBodyMode.multipart);
      final fields = request.spec.body.multipart;
      expect(fields.map((f) => f.name), ['title', 'avatar', 'report']);

      expect(fields[0].isFile, isFalse);
      expect(fields[0].value, 'Hello world');

      expect(fields[1].isFile, isTrue);
      expect(fields[1].path, '/tmp/avatar.png');
      expect(fields[1].contentType, 'image/png');

      expect(fields[2].isFile, isTrue);
      expect(fields[2].path, '~/docs/report.pdf');
      expect(fields[2].contentType, 'application/pdf');
      expect(fields[2].filename, 'annual.pdf');
    });

    test('imports form-urlencoded and xml bodies', () {
      const source = '''
post {
  url: https://api.example.com/form
  body: form-urlencoded
  auth: none
}

body:form-urlencoded {
  name: Ada Lovelace
  role: engineer
}
''';
      final form = importBrunoRequest(source).collection.requests.single;
      expect(form.spec.body.mode, ApiBodyMode.raw);
      expect(
        form.spec.body.text,
        'name=${Uri.encodeQueryComponent('Ada Lovelace')}&role=engineer',
      );
      expect(
        form.spec.headers.any(
          (h) =>
              h.key.toLowerCase() == 'content-type' &&
              h.value == 'application/x-www-form-urlencoded',
        ),
        isTrue,
      );

      const xmlSource = '''
post {
  url: https://api.example.com/xml
  body: xml
  auth: none
}

body:xml {
  <note><to>Ada</to></note>
}
''';
      final xml = importBrunoRequest(xmlSource).collection.requests.single;
      expect(xml.spec.body.mode, ApiBodyMode.raw);
      expect(xml.spec.body.text, '<note><to>Ada</to></note>');
      expect(
        xml.spec.headers.any(
          (h) =>
              h.key.toLowerCase() == 'content-type' &&
              h.value == 'application/xml',
        ),
        isTrue,
      );
    });

    test('imports bearer, basic, apikey, digest and inherit auth', () {
      ApiRequest parse(String methodAuth, String blocks) =>
          importBrunoRequest('''
post {
  url: https://api.example.com/auth
  auth: $methodAuth
}

$blocks
''').collection.requests.single;

      final bearer = parse('bearer', 'auth:bearer {\n  token: abc123\n}');
      expect(bearer.auth.type, ApiAuthType.bearer);
      expect(bearer.auth.token, 'abc123');

      final basic = parse(
        'basic',
        'auth:basic {\n  username: ada\n  password: secret\n}',
      );
      expect(basic.auth.type, ApiAuthType.basic);
      expect(basic.auth.username, 'ada');
      expect(basic.auth.password, 'secret');

      final apiKeyHeader = parse(
        'apikey',
        'auth:apikey {\n  key: X-API-Key\n  value: k\n  placement: header\n}',
      );
      expect(apiKeyHeader.auth.type, ApiAuthType.apiKey);
      expect(apiKeyHeader.auth.apiKeyName, 'X-API-Key');
      expect(apiKeyHeader.auth.apiKeyValue, 'k');
      expect(apiKeyHeader.auth.apiKeyInHeader, isTrue);

      final apiKeyQuery = parse(
        'apikey',
        'auth:apikey {\n  key: api_key\n  value: k\n  placement: query\n}',
      );
      expect(apiKeyQuery.auth.apiKeyInHeader, isFalse);

      final digest = parse(
        'digest',
        'auth:digest {\n  username: ada\n  password: pw\n}',
      );
      expect(digest.auth.type, ApiAuthType.digest);
      expect(digest.auth.username, 'ada');
      expect(digest.auth.password, 'pw');

      final inherit = parse('inherit', '');
      expect(inherit.auth.type, ApiAuthType.inherit);
    });

    test('warns once on unsupported auth and ignores harmless blocks', () {
      const source = '''
meta {
  name: Unsupported auth
}

post {
  url: https://api.example.com/x
  body: none
  auth: awsv4
}

auth:awsv4 {
  accessKeyId: abc
  secretAccessKey: def
}

script:pre-request {
  console.log("hi");
}

tests {
  expect(true).toBe(true);
}

docs {
  Some docs
}

mystery {
  value: 1
}
''';
      final result = importBrunoRequest(source);
      final request = result.collection.requests.single;
      expect(request.auth.type, ApiAuthType.none);
      expect(result.warnings.where((w) => w.contains('awsv4')).length, 1);
      expect(result.warnings.where((w) => w.contains('mystery')).length, 1);
      expect(
        result.warnings.any((w) => w.contains('script') || w.contains('tests')),
        isFalse,
      );
    });

    test(
      'imports GraphQL raw query with variables block and structured body',
      () {
        const rawSource = '''
post {
  url: https://api.example.com/graphql
  body: graphql
  auth: none
}

body:graphql {
  query {
    viewer {
      id
      name
    }
  }
}

body:graphql:vars {
  {
    "withFriends": false
  }
}
''';
        final raw = importBrunoRequest(rawSource).collection.requests.single;
        expect(raw.spec.body.mode, ApiBodyMode.graphql);
        expect(raw.spec.body.text, contains('viewer'));
        expect(raw.spec.body.graphqlVariables, contains('withFriends'));

        const structuredSource = '''
post {
  url: https://api.example.com/graphql
  body: graphql
  auth: none
}

graphql {
  query: query GetUser(\$id: ID!) { user(id: \$id) { id } }
  variables: {"id": "1"}
}
''';
        final structured = importBrunoRequest(structuredSource)
            .collection
            .requests
            .single;
        expect(structured.spec.body.mode, ApiBodyMode.graphql);
        expect(structured.spec.body.text, contains('GetUser'));
        expect(structured.spec.body.graphqlVariables, '{"id": "1"}');
      },
    );

    test('falls back to URL last segment for request name', () {
      final request = importBrunoRequest('''
get {
  url: https://api.example.com/v1/widgets/
  body: none
  auth: none
}
''').collection.requests.single;
      expect(request.name, 'widgets');
    });

    test('empty, malformed and non-request input throws FormatException', () {
      expect(() => importBrunoRequest(''), throwsFormatException);
      expect(() => importBrunoRequest('   \n\t '), throwsFormatException);
      expect(
        () => importBrunoRequest('get {\n  url: https://api.example.com\n'),
        throwsFormatException,
      );
      expect(
        () => importBrunoRequest(
          'meta { name: Missing }\nget {\n  body: none\n}',
        ),
        throwsFormatException,
      );
      expect(
        () => importBrunoRequest('meta { name: No method }'),
        throwsFormatException,
      );
      expect(
        () => importBrunoRequest('not a bruno request at all'),
        throwsFormatException,
      );
    });
  });

  group('OpenCollection YAML request files', () {
    test('imports GET with params, headers and settings', () {
      const source = '''
info:
  name: List users
  type: http
  seq: 1
http:
  method: get
  url: https://api.example.com/users/:id
  params:
    - name: id
      value: "42"
      type: path
    - name: page
      value: "2"
      type: query
    - name: off
      value: ignored
      type: query
      disabled: true
  headers:
    - name: Accept
      value: application/json
    - name: X-Disabled
      value: "no"
      disabled: true
settings:
  timeout: 5000
  followRedirects: false
  maxRedirects: 2
  encodeUrl: true
runtime:
  scripts: []
''';
      final result = importBrunoRequest(source, fallbackName: 'Bruno API');
      expect(result.warnings, isEmpty);
      expect(result.collection.name, 'Bruno API');
      final request = result.collection.requests.single;
      expect(request.name, 'List users');
      expect(request.spec.method, 'GET');
      expect(request.spec.url, 'https://api.example.com/users/42');

      expect(request.params.map((p) => p.key), ['page', 'off']);
      expect(request.params[0].value, '2');
      expect(request.params[0].enabled, isTrue);
      expect(request.params[1].enabled, isFalse);

      expect(request.spec.headers.map((h) => h.key), ['Accept', 'X-Disabled']);
      expect(request.spec.headers[0].enabled, isTrue);
      expect(request.spec.headers[1].enabled, isFalse);

      expect(request.spec.settings.timeoutMs, 5000);
      expect(request.spec.settings.followRedirects, isFalse);
      expect(request.spec.settings.maxRedirects, 2);
    });

    test('imports POST JSON body', () {
      const source = '''
info:
  name: Create user
  type: http
http:
  method: post
  url: https://api.example.com/users
  body:
    type: json
    data: |
      {
        "name": "Ada"
      }
  auth:
    type: none
''';
      final request = importBrunoRequest(source).collection.requests.single;
      expect(request.name, 'Create user');
      expect(request.spec.method, 'POST');
      expect(request.spec.body.mode, ApiBodyMode.json);
      expect((jsonDecode(request.spec.body.text) as Map)['name'], 'Ada');
    });

    test('imports form-urlencoded list and multipart data', () {
      const formSource = '''
info:
  name: Form
  type: http
http:
  method: POST
  url: https://api.example.com/form
  body:
    type: form-urlencoded
    data:
      - name: name
        value: Ada Lovelace
      - name: role
        value: engineer
      - name: skipped
        value: x
        disabled: true
''';
      final form = importBrunoRequest(formSource).collection.requests.single;
      expect(form.spec.body.mode, ApiBodyMode.raw);
      expect(
        form.spec.body.text,
        'name=${Uri.encodeQueryComponent('Ada Lovelace')}&role=engineer',
      );
      expect(
        form.spec.headers.any(
          (h) =>
              h.key.toLowerCase() == 'content-type' &&
              h.value == 'application/x-www-form-urlencoded',
        ),
        isTrue,
      );

      const multipartSource = '''
info:
  name: Upload
  type: http
http:
  method: POST
  url: https://api.example.com/upload
  body:
    type: multipart-form
    data:
      - name: title
        type: text
        value: Hello
      - name: avatar
        type: file
        path: /tmp/a.png
        filename: a.png
        contentType: image/png
      - name: nested
        filePath: C:/files/b.txt
''';
      final multipart = importBrunoRequest(multipartSource)
          .collection
          .requests
          .single;
      expect(multipart.spec.body.mode, ApiBodyMode.multipart);
      final fields = multipart.spec.body.multipart;
      expect(fields.map((f) => f.name), ['title', 'avatar', 'nested']);
      expect(fields[0].isFile, isFalse);
      expect(fields[0].value, 'Hello');
      expect(fields[1].isFile, isTrue);
      expect(fields[1].path, '/tmp/a.png');
      expect(fields[1].filename, 'a.png');
      expect(fields[1].contentType, 'image/png');
      expect(fields[2].isFile, isTrue);
      expect(fields[2].path, 'C:/files/b.txt');
    });

    test('imports flat and nested auth maps', () {
      ApiRequest parse(String authYaml) => importBrunoRequest('''
info:
  name: Auth
  type: http
http:
  method: GET
  url: https://api.example.com/auth
  auth:
$authYaml
''').collection.requests.single;

      final bearer = parse('    type: bearer\n    token: tok');
      expect(bearer.auth.type, ApiAuthType.bearer);
      expect(bearer.auth.token, 'tok');

      final basicNested = parse('''
    type: basic
    basic:
      username: ada
      password: secret
''');
      expect(basicNested.auth.type, ApiAuthType.basic);
      expect(basicNested.auth.username, 'ada');
      expect(basicNested.auth.password, 'secret');

      final apiKey = parse('''
    type: apikey
    key: X-API-Key
    value: k
    placement: query
''');
      expect(apiKey.auth.type, ApiAuthType.apiKey);
      expect(apiKey.auth.apiKeyName, 'X-API-Key');
      expect(apiKey.auth.apiKeyValue, 'k');
      expect(apiKey.auth.apiKeyInHeader, isFalse);

      final digest = parse('''
    type: digest
    username: ada
    password: pw
''');
      expect(digest.auth.type, ApiAuthType.digest);
      expect(digest.auth.username, 'ada');
      expect(digest.auth.password, 'pw');

      final inherit = parse('    type: inherit');
      expect(inherit.auth.type, ApiAuthType.inherit);

      final unsupported = importBrunoRequest('''
info:
  name: Unknown auth
  type: http
http:
  method: GET
  url: https://api.example.com/auth
  auth:
    type: oauth2
''');
      expect(
        unsupported.collection.requests.single.auth.type,
        ApiAuthType.none,
      );
      expect(unsupported.warnings, isNotEmpty);
    });

    test('imports GraphQL type from body data and top-level graphql map', () {
      const bodySource = '''
info:
  name: Viewer
  type: graphql
http:
  method: POST
  url: https://api.example.com/graphql
  body:
    type: graphql
    data:
      query: "{ viewer { id } }"
      variables:
        withFriends: false
''';
      final bodyRequest = importBrunoRequest(bodySource)
          .collection
          .requests
          .single;
      expect(bodyRequest.spec.body.mode, ApiBodyMode.graphql);
      expect(bodyRequest.spec.body.text, '{ viewer { id } }');
      expect(bodyRequest.spec.body.graphqlVariables, contains('false'));

      const topLevelSource = '''
info:
  name: Me
  type: graphql
http:
  method: POST
  url: https://api.example.com/graphql
graphql:
  query: "{ me { id } }"
  variables:
    id: "1"
''';
      final topRequest = importBrunoRequest(topLevelSource)
          .collection
          .requests
          .single;
      expect(topRequest.name, 'Me');
      expect(topRequest.spec.body.mode, ApiBodyMode.graphql);
      expect(topRequest.spec.body.text, '{ me { id } }');
      expect(topRequest.spec.body.graphqlVariables, contains('"1"'));
    });

    test('rejects folder, OpenAPI and invalid YAML documents', () {
      const folder = '''
info:
  name: Folder
  type: folder
http:
  method: GET
  url: https://api.example.com/x
''';
      expect(() => importBrunoRequest(folder), throwsFormatException);

      const openApi = '''
openapi: 3.0.0
info:
  title: Todo API
  version: 1.0.0
paths:
  /todos:
    get:
      summary: List todos
''';
      expect(() => importBrunoRequest(openApi), throwsFormatException);

      expect(
        () => importBrunoRequest(
          'info:\n  name: Broken\n  type: http\nhttp: [\n',
        ),
        throwsFormatException,
      );
      expect(() => importBrunoRequest('just a string'), throwsFormatException);
      expect(
        () => importBrunoRequest('info:\n  type: http\nhttp:\n  method: GET\n'),
        throwsFormatException,
      );
    });
  });

  group('looksLikeBrunoDocument', () {
    test('detects both Bruno shapes', () {
      expect(
        looksLikeBrunoDocument('''
meta {
  name: Test
}
get {
  url: https://api.example.com
}
'''),
        isTrue,
      );
      expect(
        looksLikeBrunoDocument('''
info:
  name: Test
  type: http
http:
  method: GET
  url: https://api.example.com
'''),
        isTrue,
      );
      expect(
        looksLikeBrunoDocument('''
http:
  method: GET
  url: https://api.example.com
'''),
        isTrue,
      );
    });

    test('rejects plain .http, OpenAPI, arbitrary YAML and empty input', () {
      expect(
        looksLikeBrunoDocument(
          'GET https://api.example.com/users\nAccept: application/json',
        ),
        isFalse,
      );
      expect(
        looksLikeBrunoDocument('''
openapi: 3.0.0
info:
  title: API
paths: {}
'''),
        isFalse,
      );
      expect(looksLikeBrunoDocument('foo: bar\nitems:\n  - a'), isFalse);
      expect(looksLikeBrunoDocument(''), isFalse);
      expect(looksLikeBrunoDocument('   \n'), isFalse);
      expect(looksLikeBrunoDocument('{{{ not valid'), isFalse);
      expect(
        looksLikeBrunoDocument('get {\n  url: https://api.example.com\n'),
        isTrue,
      );
    });
  });
}
