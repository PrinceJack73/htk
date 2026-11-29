import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_variables.dart';

ApiVariable _var(String key, String value, {bool secret = false}) =>
    ApiVariable(key: key, value: value, secret: secret);

void main() {
  group('ApiVariableScope', () {
    test(
      'resolves values and leaves unresolved names literal with warnings',
      () {
        final scope = ApiVariableScope(values: {'base': 'https://api.test'});
        expect(scope.resolve('{{base}}/v1'), 'https://api.test/v1');
        expect(scope.resolve('{{missing}}/v1'), '{{missing}}/v1');
        expect(scope.unresolved, {'missing'});
        expect(scope.warnings.single, contains('{{missing}}'));
      },
    );

    test('escaped \\{{name}} stays a literal and is not a warning', () {
      final scope = ApiVariableScope(values: {'name': 'Ada'});
      expect(scope.resolve(r'\{{name}}'), '{{name}}');
      expect(scope.resolve(r'\{{other}}'), '{{other}}');
      expect(scope.unresolved, isEmpty);
    });

    test('follows nested variable references with a depth guard', () {
      final scope = ApiVariableScope(
        values: {'a': '{{b}}', 'b': '{{c}}', 'c': 'done'},
      );
      expect(scope.resolve('x-{{a}}'), 'x-done');

      final loop = ApiVariableScope(values: {'a': '{{b}}', 'b': '{{a}}'});
      expect(loop.resolve('{{a}}'), '{{a}}');
      expect(loop.unresolved, isNotEmpty);
    });

    test('request → environment → collection → globals precedence', () {
      final collection = ApiCollection(
        variables: [ApiKeyValue(key: 'base', value: 'collection')],
      );
      final environment = ApiEnvironment(
        variables: [
          _var('base', 'environment'),
          _var('envOnly', 'yes'),
          _var('shared', 'env'),
        ],
      );
      final request = ApiRequest(
        variables: [_var('base', 'request'), _var('reqOnly', 'yes')],
      );
      final globals = ApiGlobals(
        variables: [
          _var('base', 'globals'),
          _var('globalOnly', 'yes'),
          _var('shared', 'globals'),
        ],
      );
      final scope = apiBuildVariableScope(
        request: request,
        collection: collection,
        environment: environment,
        globals: globals,
      );
      expect(scope.values['base'], 'request');
      expect(scope.values['shared'], 'env');
      expect(scope.values['envOnly'], 'yes');
      expect(scope.values['globalOnly'], 'yes');
      expect(scope.values['reqOnly'], 'yes');
    });

    test('secrets resolve from the supplied map only', () {
      final environment = ApiEnvironment(
        variables: [_var('token', '', secret: true), _var('plain', 'visible')],
      );
      final request = ApiRequest();
      final withSecret = apiBuildVariableScope(
        request: request,
        environment: environment,
        resolvedSecrets: {'token': 's3cret'},
      );
      expect(withSecret.resolve('{{token}}'), 's3cret');
      expect(withSecret.secretNames, {'token'});

      final missing = apiBuildVariableScope(
        request: request,
        environment: environment,
      );
      expect(missing.resolve('{{token}}'), '{{token}}');
      expect(missing.unresolved, {'token'});
    });
  });

  group('request resolution', () {
    test('substitutes URL, params, headers, body, auth and settings', () {
      final request = ApiRequest(
        spec: ApiRequestSpec(
          method: '{{method}}',
          url: '{{base}}/v1',
          headers: [ApiKeyValue(key: 'X-{{key}}', value: '{{value}}')],
          body: ApiBody(mode: ApiBodyMode.raw, text: '{"who":"{{who}}"}'),
          settings: ApiSettings(timeoutMs: 1000, httpVersion: '{{version}}'),
        ),
        params: [ApiKeyValue(key: 'q', value: '{{value}}')],
        auth: ApiAuth(type: ApiAuthType.bearer, token: '{{token}}'),
        variables: [_var('local', 'l')],
      );
      final scope = ApiVariableScope(
        values: {
          'method': 'post',
          'base': 'https://api.test',
          'key': 'Key',
          'value': 'v',
          'who': 'Ada',
          'token': 'tok',
          'version': 'h2',
        },
      );
      final resolved = request.resolveStrings(scope.resolve);
      expect(resolved.spec.method, 'post');
      expect(resolved.spec.url, 'https://api.test/v1');
      expect(resolved.spec.headers.single.key, 'X-Key');
      expect(resolved.spec.headers.single.value, 'v');
      expect(resolved.params.single.value, 'v');
      expect(resolved.spec.body.text, '{"who":"Ada"}');
      expect(resolved.auth.token, 'tok');
      expect(resolved.spec.settings.httpVersion, 'h2');
    });

    test('multipart and GraphQL fields resolve as well', () {
      final request = ApiRequest(
        spec: ApiRequestSpec(
          body: ApiBody(
            mode: ApiBodyMode.multipart,
            multipart: [
              ApiMultipartField(name: 'title', value: '{{title}}'),
              ApiMultipartField(
                name: 'file',
                path: '/tmp/{{name}}.txt',
                filename: '{{name}}.txt',
                contentType: 'text/plain',
                isFile: true,
              ),
            ],
          ),
        ),
      );
      final resolved = request.resolveStrings(
        ApiVariableScope(values: {'title': 'hello', 'name': 'a'}).resolve,
      );
      expect(resolved.spec.body.multipart.first.value, 'hello');
      expect(resolved.spec.body.multipart.last.path, '/tmp/a.txt');
      expect(resolved.spec.body.multipart.last.filename, 'a.txt');
    });
  });
}
