import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/http_file_import.dart';

const _fixture = '''
@base = https://api.test
@token = secret-token

# A leading comment is ignored.

### List users
GET {{base}}/v1/users?page=2
Accept: application/json
Authorization: Bearer {{token}}

### Create user
POST {{base}}/v1/users
Content-Type: application/json

{
  "name": "Ada",
  "active": true
}
> {%
  client.test("created", function () {
    client.assert(response.status === 201);
  });
%}

### Update user
PATCH {{base}}/v1/users/1
Content-Type: text/plain

hello
world

### Delete user
DELETE {{base}}/v1/users/1

### Check health
HEAD {{base}}/v1/ping

### Options
OPTIONS {{base}}/v1/ping

### Form submit
PUT {{base}}/v1/users/1
Content-Type: application/x-www-form-urlencoded

a=1&b=two
''';

void main() {
  test('parses separators, names, variables, headers and bodies', () {
    final result = parseHttpFile(_fixture);
    final collection = result.collection;

    expect(collection.name, defaultHttpFileCollectionName);
    expect(collection.variables.map((v) => v.key), ['base', 'token']);
    expect(collection.requests.length, 7);

    final list = collection.requests.first;
    expect(list.name, 'List users');
    expect(list.spec.method, 'GET');
    expect(list.spec.url, 'https://api.test/v1/users');
    expect(list.params.single.key, 'page');
    expect(list.params.single.value, '2');
    expect(list.spec.headers.first.value, 'application/json');
    expect(
      list.spec.headers.firstWhere((h) => h.key == 'Authorization').value,
      'Bearer secret-token',
    );

    final create = collection.requests.elementAt(1);
    expect(create.name, 'Create user');
    expect(create.spec.method, 'POST');
    expect(create.spec.body.mode, ApiBodyMode.json);
    expect(create.spec.body.text, '{\n  "name": "Ada",\n  "active": true\n}');
    // The response handler after the body is ignored entirely.
    expect(create.spec.body.text, isNot(contains('client.test')));

    final update = collection.requests.elementAt(2);
    expect(update.spec.method, 'PATCH');
    expect(update.spec.body.mode, ApiBodyMode.raw);
    expect(update.spec.body.text, 'hello\nworld');

    final form = collection.requests.last;
    expect(form.name, 'Form submit');
    expect(form.spec.method, 'PUT');
    expect(form.spec.body.mode, ApiBodyMode.raw);
    expect(form.spec.body.text, 'a=1&b=two');

    expect(collection.requests.elementAt(3).spec.method, 'DELETE');
    expect(collection.requests.elementAt(4).spec.method, 'HEAD');
    expect(collection.requests.elementAt(5).spec.method, 'OPTIONS');
  });

  test('substitutes variables into headers and bodies', () {
    final result = parseHttpFile('''
@host = https://api.test
@name = Ada

POST {{host}}/users
Content-Type: application/json
X-Name: {{name}}

{"name":"{{name}}"}
''');
    final request = result.collection.requests.single;
    expect(request.spec.url, 'https://api.test/users');
    expect(
      request.spec.headers.firstWhere((h) => h.key == 'X-Name').value,
      'Ada',
    );
    expect(request.spec.body.text, '{"name":"Ada"}');
  });

  test('defaults bare URLs to GET and ignores script blocks', () {
    final result = parseHttpFile('''
< {%
  request.variables.set("token", "abc");
%}

https://api.test/ping

// trailing comment
''');
    final request = result.collection.requests.single;
    expect(request.spec.method, 'GET');
    expect(request.spec.url, 'https://api.test/ping');
  });

  test('warns about body-from-file directives without failing', () {
    final result = parseHttpFile('''
POST https://api.test/upload
Content-Length: 0

< ./payload.bin
''');
    final request = result.collection.requests.single;
    expect(request.spec.body.mode, ApiBodyMode.none);
    expect(result.warnings, hasLength(1));
    expect(result.warnings.single, contains('body-from-file'));
  });

  test('derives a request name from the URL when no separator name exists', () {
    final result = parseHttpFile('''
GET https://api.test/v1/widgets
''');
    expect(result.collection.requests.single.name, 'widgets');
  });

  test('rejects empty documents and files with no requests', () {
    expect(() => parseHttpFile(''), throwsFormatException);
    expect(() => parseHttpFile('   \n'), throwsFormatException);
    expect(
      () => parseHttpFile('# just a comment\n\n### Still empty'),
      throwsFormatException,
    );
  });
}
