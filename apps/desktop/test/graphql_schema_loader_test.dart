import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/graphql/schema.dart';
import 'package:htk_desktop/src/graphql/schema_loader.dart';

const _sdl = 'type Query { hello: String }';

void main() {
  test('loads SDL and introspection JSON document text', () async {
    final loader = GraphqlSchemaLoader();
    final fromSdl = await loader.loadDocumentText(_sdl);
    expect(fromSdl.queryType, 'Query');
    expect(fromSdl.types['Query']!.fields.single.name, 'hello');

    final introspection = jsonEncode({
      'data': {
        '__schema': {
          'queryType': {'name': 'Query'},
          'mutationType': null,
          'subscriptionType': null,
          'types': [
            {
              'kind': 'OBJECT',
              'name': 'Query',
              'fields': [
                {
                  'name': 'hello',
                  'type': {'kind': 'SCALAR', 'name': 'String'},
                },
              ],
            },
            {'kind': 'SCALAR', 'name': 'String'},
          ],
        },
      },
    });
    final fromJson = await loader.loadDocumentText('\uFEFF  $introspection  ');
    expect(fromJson.queryType, 'Query');
    expect(fromJson.types['Query']!.fields.single.name, 'hello');
  });

  test('rejects empty, malformed and non-introspection documents', () async {
    final loader = GraphqlSchemaLoader();
    await expectLater(
      loader.loadDocumentText('   '),
      throwsA(isA<GraphqlSchemaException>()),
    );
    await expectLater(
      loader.loadDocumentText('type Query { broken'),
      throwsA(isA<GraphqlSchemaException>()),
    );
    await expectLater(
      loader.loadDocumentText('{"hello": "world"}'),
      throwsA(
        isA<GraphqlSchemaException>().having(
          (error) => error.message,
          'message',
          allOf(contains('introspection'), contains('SDL')),
        ),
      ),
    );
    await expectLater(
      loader.loadDocumentText('{not json'),
      throwsA(isA<GraphqlSchemaException>()),
    );
  });

  test(
    'loads a local schema file and reports missing or large files',
    () async {
      final directory = Directory.systemTemp.createTempSync('htk_sdl_test_');
      addTearDown(() => directory.deleteSync(recursive: true));
      final file = File('${directory.path}/schema.graphql')
        ..writeAsStringSync(_sdl);
      final loader = GraphqlSchemaLoader();
      final schema = await loader.loadFile(file.path);
      expect(schema.types['Query']!.fields.single.name, 'hello');

      await expectLater(
        loader.loadFile('${directory.path}/missing.graphql'),
        throwsA(
          isA<GraphqlSchemaException>().having(
            (error) => error.message,
            'message',
            contains('not found'),
          ),
        ),
      );
      await expectLater(
        loader.loadFile('  '),
        throwsA(isA<GraphqlSchemaException>()),
      );

      String? expandedPath;
      final fakeLoader = GraphqlSchemaLoader(
        readFile: (path) async {
          expandedPath = path;
          return _sdl;
        },
      );
      final fromFake = await fakeLoader.loadFile('~/schema.graphql');
      expect(fromFake.queryType, 'Query');
      expect(expandedPath, isNot(contains('~')));

      final bigLoader = GraphqlSchemaLoader(
        readFile: (_) async => 'x' * (5 * 1024 * 1024 + 1),
      );
      await expectLater(
        bigLoader.loadFile('/tmp/big.graphql'),
        throwsA(
          isA<GraphqlSchemaException>().having(
            (error) => error.message,
            'message',
            contains('5 MB'),
          ),
        ),
      );
    },
  );

  test(
    'loads a URL schema with injected fetch and introspection fallback',
    () async {
      Uri? requested;
      final loader = GraphqlSchemaLoader(
        fetchText: (uri) async {
          requested = uri;
          return _sdl;
        },
      );
      final schema = await loader.loadUrl('https://api.test/graphql');
      expect(requested, Uri.parse('https://api.test/graphql'));
      expect(schema.queryType, 'Query');

      final fallback = GraphqlSchemaLoader(
        fetchText: (_) async => '<html>not graphql</html>',
        introspect: (url) async => GraphqlSchema(
          queryType: 'Query',
          mutationType: '',
          subscriptionType: '',
          types: {
            'Query': const GraphqlType(
              name: 'Query',
              kind: 'OBJECT',
              fields: [GraphqlField(name: 'fromIntrospection', type: 'String')],
            ),
          },
        ),
      );
      final introspected = await fallback.loadUrl('https://api.test/graphql');
      expect(
        introspected.types['Query']!.fields.single.name,
        'fromIntrospection',
      );

      final failing = GraphqlSchemaLoader(
        fetchText: (_) async => '<html>not graphql</html>',
        introspect: (_) async => throw const GraphqlSchemaException('disabled'),
      );
      await expectLater(
        failing.loadUrl('https://api.test/graphql'),
        throwsA(
          isA<GraphqlSchemaException>().having(
            (error) => error.message,
            'message',
            allOf(
              contains('did not return a schema document'),
              contains('introspecting it failed'),
              contains('disabled'),
            ),
          ),
        ),
      );

      await expectLater(
        GraphqlSchemaLoader().loadUrl('not a url'),
        throwsA(isA<GraphqlSchemaException>()),
      );
    },
  );

  test('loads and reports errors from a real HTTP schema endpoint', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() async => server.close(force: true));
    server.listen((request) async {
      if (request.uri.path == '/schema') {
        request.response.headers.contentType = ContentType(
          'application',
          'graphql',
        );
        request.response.write(_sdl);
        await request.response.close();
      } else if (request.uri.path == '/redirect') {
        request.response.statusCode = HttpStatus.found;
        request.response.headers.set(HttpHeaders.locationHeader, '/schema');
        await request.response.close();
      } else {
        request.response.statusCode = HttpStatus.notFound;
        await request.response.close();
      }
    });

    final base = 'http://${server.address.host}:${server.port}';
    final loader = GraphqlSchemaLoader();
    final schema = await loader.loadUrl('$base/schema');
    expect(schema.queryType, 'Query');
    final redirected = await loader.loadUrl('$base/redirect');
    expect(redirected.queryType, 'Query');
    await expectLater(
      loader.loadUrl('$base/missing'),
      throwsA(
        isA<GraphqlSchemaException>().having(
          (error) => error.message,
          'message',
          contains('404'),
        ),
      ),
    );
  });
}
