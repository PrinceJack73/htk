import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_runner.dart';
import 'package:htk_desktop/src/api/api_variables.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/api/assertions.dart';
import 'package:htk_desktop/src/api/postman.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

class _RunnerClient implements CaptureClient {
  final List<String> sentDocuments = [];
  final Map<String, proto.ApiSendResponse> responses = {};
  proto.ApiSendResponse Function(String url)? respond;
  Completer<void>? gate;
  void Function(String document)? onSend;

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    sentDocuments.add(document);
    onSend?.call(document);
    final decoded = jsonDecode(document) as Map;
    final url = decoded['url'] as String? ?? '';
    final response = respond?.call(url);
    final gate = this.gate;
    if (gate != null) await gate.future;
    return response ??
        responses[url] ??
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

ApiRequest _request(
  String id,
  String path, {
  List<ApiVariable> variables = const [],
  List<ApiAssertion> tests = const [],
  List<ApiExtraction> extract = const [],
  List<ApiKeyValue> headers = const [],
}) => ApiRequest(
  id: id,
  name: id,
  spec: ApiRequestSpec(
    method: 'GET',
    url: 'https://api.test$path',
    headers: headers,
  ),
  variables: variables,
  tests: tests,
  extract: extract,
);

void main() {
  group('data files', () {
    test('CSV handles quoted commas, quotes and embedded newlines', () {
      final data = parseApiRunData(
        'id,name,note\r\n'
        '1,"Smith, John","line one\nline two"\r\n'
        '2,"He said ""hi""",plain\r\n',
        fileName: 'users.csv',
      );
      expect(data.format, 'csv');
      expect(data.columns, ['id', 'name', 'note']);
      expect(data.rows, hasLength(2));
      expect(data.rows.first['name'], 'Smith, John');
      expect(data.rows.first['note'], 'line one\nline two');
      expect(data.rows.last['name'], 'He said "hi"');
      expect(data.summary, '2 rows · 3 columns');

      final bom = parseApiRunData('\uFEFFa,b\n1,2\n', fileName: 'bom.csv');
      expect(bom.columns, ['a', 'b']);
    });

    test('CSV pads short rows and rejects malformed files', () {
      final data = parseApiRunData('a,b\n1\n', fileName: 'x.csv');
      expect(data.rows, hasLength(1));
      expect(data.rows.single, {'a': '1', 'b': ''});

      expect(
        () => parseApiRunData('a,b\n1,2,3\n', fileName: 'x.csv'),
        throwsA(isA<ApiRunDataException>()),
      );
      expect(
        () => parseApiRunData('a,a\n1,2\n', fileName: 'x.csv'),
        throwsA(isA<ApiRunDataException>()),
      );
      expect(
        () => parseApiRunData('a\n"unterminated\n', fileName: 'x.csv'),
        throwsA(isA<ApiRunDataException>()),
      );
    });

    test('JSON data accepts objects, scalar values and union columns', () {
      final data = parseApiRunData(
        '[{"id":1,"admin":true,"note":null},'
        '{"id":2,"name":"Ada","extra":3.5}]',
        fileName: 'rows.json',
      );
      expect(data.format, 'json');
      expect(data.columns, ['id', 'admin', 'note', 'name', 'extra']);
      expect(data.rows.first['id'], '1');
      expect(data.rows.first['admin'], 'true');
      expect(data.rows.first['note'], '');
      expect(data.rows.first['name'], '');
      expect(data.rows.last['name'], 'Ada');
      expect(data.rows.last['extra'], '3.5');
      expect(data.rows.last['admin'], '');
    });

    test('JSON data rejects non-arrays, non-objects and nested values', () {
      expect(
        () => parseApiRunData('{"id":1}', fileName: 'x.json'),
        throwsA(isA<ApiRunDataException>()),
      );
      expect(
        () => parseApiRunData('[1]', fileName: 'x.json'),
        throwsA(isA<ApiRunDataException>()),
      );
      expect(
        () => parseApiRunData('[{"id":{"nested":1}}]', fileName: 'x.json'),
        throwsA(isA<ApiRunDataException>()),
      );
      expect(
        () => parseApiRunData('[]', fileName: 'x.json'),
        throwsA(isA<ApiRunDataException>()),
      );
    });
  });

  group('extraction', () {
    test('reads JSON paths, headers and status', () {
      final results = evaluateApiExtractions(
        [
          ApiExtraction(
            name: 'id',
            source: ApiExtractionSource.json,
            path: r'$.data.items[0].id',
          ),
          ApiExtraction(
            name: 'requestId',
            source: ApiExtractionSource.header,
            path: 'X-Request-Id',
          ),
          ApiExtraction(name: 'code', source: ApiExtractionSource.status),
          ApiExtraction(
            name: 'missing',
            source: ApiExtractionSource.json,
            path: r'$.nope',
          ),
        ],
        status: 201,
        headers: [ApiKeyValue(key: 'x-request-id', value: 'r-1')],
        body: utf8.encode('{"data":{"items":[{"id":42}]}}'),
      );
      expect(results[0].found, isTrue);
      expect(results[0].value, '42');
      expect(results[1].value, 'r-1');
      expect(results[2].value, '201');
      expect(results[3].found, isFalse);
      expect(results[3].error, contains('not found'));
    });

    test('reports invalid rows, duplicates and non-JSON bodies', () {
      final results = evaluateApiExtractions(
        [
          ApiExtraction(name: 'bad name', path: r'$.id'),
          ApiExtraction(name: 'id', path: r'$.id'),
          ApiExtraction(name: 'id', path: r'$.other'),
          ApiExtraction(name: 'broken', path: r'$.items['),
          ApiExtraction(name: 'body', path: r'$.id'),
        ],
        status: 200,
        body: utf8.encode('not json'),
      );
      expect(results[0].error, contains('Use letters'));
      expect(results[1].error, contains('Duplicate'));
      expect(results[2].error, contains('Duplicate'));
      expect(results[3].error, contains('unterminated'));
      expect(results[4].error, contains('not JSON'));
    });

    test('JSON path syntax can be validated without a document', () {
      expect(validateApiJsonPathSyntax(r'$.a.b[0]["c d"]'), isNull);
      expect(validateApiJsonPathSyntax(r'$.a['), isNotNull);
      expect(validateApiJsonPathSyntax('   '), 'JSON path is empty.');
    });

    test('extraction persists and reloads with the collection document', () {
      final collection = ApiCollection(
        id: 'col_extract',
        name: 'Extract',
        items: [
          _request(
            'req_1',
            '/login',
            extract: [
              ApiExtraction(
                name: 'token',
                source: ApiExtractionSource.header,
                path: 'X-Token',
              ),
              ApiExtraction(
                name: 'id',
                source: ApiExtractionSource.json,
                path: r'$.id',
              ),
            ],
          ),
        ],
      );
      final warnings = <String>[];
      final reloaded = ApiCollection.fromJsonString(
        collection.toJsonString(),
        warnings: warnings,
      );
      final request = reloaded.requests.single;
      expect(warnings, isEmpty);
      expect(request.extract, hasLength(2));
      expect(request.extract.first.name, 'token');
      expect(request.extract.first.source, ApiExtractionSource.header);
      expect(request.extract.last.path, r'$.id');
    });

    test('Postman import/export warns that extraction is not converted', () {
      final imported = importPostmanCollection(
        jsonEncode({
          'info': {'name': 'With scripts'},
          'item': [
            {
              'name': 'Login',
              'request': {'method': 'GET', 'url': 'https://api.test/login'},
              'event': [
                {
                  'listen': 'test',
                  'script': {
                    'exec': [
                      'pm.expect(pm.response.json().token).to.be.a("string");',
                    ],
                  },
                },
              ],
            },
          ],
        }),
      );
      expect(imported.warnings.join('\n'), contains('not supported'));

      final warnings = <String>[];
      encodePostmanCollection(
        ApiCollection(
          name: 'Extract',
          items: [
            _request(
              'req_1',
              '/login',
              extract: [ApiExtraction(name: 'id', path: r'$.id')],
            ),
          ],
        ),
        warnings: warnings,
      );
      expect(warnings.join('\n'), contains('Extract rules'));
    });
  });

  group('run scope', () {
    test('run variables sit between environment and request scopes', () {
      final request = ApiRequest(
        variables: [ApiVariable(key: 'value', value: 'request')],
      );
      final collection = ApiCollection(
        variables: [ApiKeyValue(key: 'value', value: 'collection')],
      );
      final environment = ApiEnvironment(
        variables: [ApiVariable(key: 'value', value: 'environment')],
      );
      final scope = apiBuildVariableScope(
        request: request,
        collection: collection,
        environment: environment,
        globals: ApiGlobals(
          variables: [ApiVariable(key: 'value', value: 'global')],
        ),
        runVariables: {'value': 'run'},
      );
      expect(scope.resolve('{{value}}'), 'request');

      final withoutRequest = apiBuildVariableScope(
        request: ApiRequest(),
        collection: collection,
        environment: environment,
        globals: ApiGlobals(
          variables: [ApiVariable(key: 'value', value: 'global')],
        ),
        runVariables: {'value': 'run'},
      );
      expect(withoutRequest.resolve('{{value}}'), 'run');
    });
  });

  group('controller runner', () {
    late Directory temp;
    late _RunnerClient client;
    late ApiWorkspaceController controller;

    setUp(() {
      temp = Directory.systemTemp.createTempSync('htk-runner');
      client = _RunnerClient();
      controller = ApiWorkspaceController(downloadDirectory: temp.path);
      controller.setClient(client, connected: true);
    });

    tearDown(() {
      controller.dispose();
      if (temp.existsSync()) temp.deleteSync(recursive: true);
    });

    test(
      'runs saved order, chains extraction and keeps request precedence',
      () async {
        final collection = ApiCollection(
          id: 'col_run',
          name: 'Chained',
          variables: [ApiKeyValue(key: 'envVar', value: 'collection')],
          items: [
            _request(
              'req_login',
              '/login',
              extract: [
                ApiExtraction(
                  name: 'token',
                  source: ApiExtractionSource.header,
                  path: 'X-Token',
                ),
                ApiExtraction(
                  name: 'id',
                  source: ApiExtractionSource.json,
                  path: r'$.value',
                ),
                ApiExtraction(name: 'code', source: ApiExtractionSource.status),
              ],
            ),
            _request(
              'req_me',
              '/me?env={{envVar}}&iter={{iterVar}}&req={{reqVar}}'
                  '&token={{token}}&id={{id}}&code={{code}}',
              variables: [ApiVariable(key: 'reqVar', value: 'request')],
            ),
          ],
        );
        controller.collections = [collection];
        controller.globals = ApiGlobals(
          variables: [ApiVariable(key: 'envVar', value: 'global')],
        );
        controller.environments = [
          ApiEnvironment(
            name: 'Env',
            variables: [ApiVariable(key: 'envVar', value: 'environment')],
          ),
        ];
        controller.activeEnvironmentId = controller.environments.single.id;
        controller.selectCollection(collection);

        // An unsaved draft must not be used or overwritten by a run.
        final draft = controller.draftFor(collection.requests.first);
        draft.spec.url = 'https://api.test/draft-only';
        controller.updateDraft(draft);

        final data = File('${temp.path}/data.csv')
          ..writeAsStringSync('iterVar,reqVar\niterated,data\n');
        controller.setRunDataPath(data.path);
        expect(controller.runDataError, isNull);
        expect(controller.runDataPreview!.rows, hasLength(1));

        final before = collection.toJsonString();
        client.respond = (url) => url.contains('/login')
            ? proto.ApiSendResponse(
                status: 201,
                body: utf8.encode('{"value": 42}'),
                headers: [proto.Header(name: 'X-Token', value: 'tok-123')],
              )
            : proto.ApiSendResponse(
                status: 200,
                body: utf8.encode('{"ok":true}'),
              );

        await controller.startRun();

        expect(client.sentDocuments, hasLength(2));
        final first = jsonDecode(client.sentDocuments[0]) as Map;
        expect(first['url'], 'https://api.test/login');
        expect(draft.spec.url, 'https://api.test/draft-only');

        final second = jsonDecode(client.sentDocuments[1]) as Map;
        final uri = Uri.parse(second['url'] as String);
        expect(uri.queryParameters['env'], 'environment');
        expect(uri.queryParameters['iter'], 'iterated');
        expect(uri.queryParameters['req'], 'request');
        expect(uri.queryParameters['token'], 'tok-123');
        expect(uri.queryParameters['id'], '42');
        expect(uri.queryParameters['code'], '201');

        // The saved collection was never mutated by the run.
        expect(collection.toJsonString(), before);

        final run = controller.run!;
        expect(run.finished, isTrue);
        expect(run.rows, hasLength(2));
        expect(run.rows[0].extracted, {
          'token': 'tok-123',
          'id': '42',
          'code': '201',
        });
        expect(run.rows[0].missingVariables, isEmpty);
        expect(run.summary, '2 passed / 0 failed');
        expect(run.reportPath, isNotNull);
        expect(File(run.reportPath!).existsSync(), isTrue);
      },
    );

    test('stop-on-failure stops after the failing request', () async {
      final collection = ApiCollection(
        id: 'col_stop',
        name: 'Stop',
        items: [
          _request('req_1', '/one'),
          _request(
            'req_2',
            '/two',
            tests: [
              ApiAssertion(
                type: ApiAssertionType.status,
                operator: ApiAssertionOperator.equals,
                expected: '200',
              ),
            ],
          ),
          _request('req_3', '/three'),
        ],
      );
      controller.collections = [collection];
      controller.selectCollection(collection);
      controller.setRunStopOnFailure(true);
      controller.setRunIterations(1);
      client.respond = (url) => url.endsWith('/two')
          ? proto.ApiSendResponse(status: 500, body: utf8.encode('{}'))
          : proto.ApiSendResponse(status: 200, body: utf8.encode('{}'));

      await controller.startRun();

      expect(client.sentDocuments, hasLength(2));
      expect(controller.run!.rows, hasLength(2));
      expect(controller.run!.rows[1].failed, isTrue);
      expect(controller.run!.stopped, isTrue);
      expect(controller.run!.summary, '1 passed / 1 failed');
    });

    test('stop request cancels after the in-flight request only', () async {
      final collection = ApiCollection(
        id: 'col_cancel',
        name: 'Cancel',
        items: [_request('req_1', '/one'), _request('req_2', '/two')],
      );
      controller.collections = [collection];
      controller.selectCollection(collection);
      client.onSend = (_) => controller.stopRun();

      await controller.startRun();

      expect(client.sentDocuments, hasLength(1));
      expect(controller.run!.rows, hasLength(1));
      expect(controller.run!.stopped, isTrue);
      expect(controller.run!.rows.single.done, isTrue);
    });

    test('overlapping startRun calls are ignored', () async {
      final collection = ApiCollection(
        id: 'col_overlap',
        name: 'Overlap',
        items: [_request('req_1', '/one'), _request('req_2', '/two')],
      );
      controller.collections = [collection];
      controller.selectCollection(collection);
      client.gate = Completer<void>();
      final first = controller.startRun();
      await Future<void>.delayed(Duration.zero);
      expect(controller.running, isTrue);
      await controller.startRun();
      expect(client.sentDocuments, hasLength(1));
      controller.stopRun();
      client.gate!.complete();
      await first;
      expect(client.sentDocuments, hasLength(1));
      expect(controller.running, isFalse);
    });

    test('run summary aggregates requests, assertions and extractions', () {
      final run = ApiCollectionRun(
        collectionId: 'col',
        collectionName: 'Aggregate',
        folderId: null,
        folderName: null,
        requestCount: 2,
        iterations: 1,
        dataFileName: null,
        startedAt: DateTime.utc(2026),
        expectedRows: 2,
      );
      run.rows.add(
        ApiRunRow(
            iteration: 1,
            requestId: 'a',
            name: 'A',
            method: 'GET',
            url: 'https://api.test/a',
          )
          ..done = true
          ..status = 200
          ..assertions = const [
            ApiTestResult(assertionId: 'a1', name: 'one', passed: true),
            ApiTestResult(assertionId: 'a2', name: 'two', passed: true),
          ],
      );
      run.rows.add(
        ApiRunRow(
            iteration: 1,
            requestId: 'b',
            name: 'B',
            method: 'GET',
            url: 'https://api.test/b',
          )
          ..done = true
          ..status = 500
          ..assertions = const [
            ApiTestResult(assertionId: 'b1', name: 'one', passed: true),
            ApiTestResult(assertionId: 'b2', name: 'two', passed: false),
          ],
      );
      expect(run.passed, 1);
      expect(run.failed, 1);
      expect(run.passedAssertions, 3);
      expect(run.failedAssertions, 1);
      expect(run.completed, 2);
      expect(run.summary, '1 passed / 1 failed');
    });

    test('report filenames carry a UTC timestamp', () {
      expect(
        apiRunReportFileName(
          'Payments / v2',
          startedAt: DateTime.utc(2026, 11, 29, 12, 34, 56),
        ),
        'htk-run-payments-v2-20261129-123456.json',
      );
      expect(
        apiRunReportFileName(
          'Payments',
          startedAt: DateTime.utc(2026, 1, 2, 3, 4, 5),
        ),
        'htk-run-payments-20260102-030405.json',
      );
    });

    test('report export adds a collision suffix instead of overwriting', () async {
      final collection = ApiCollection(
        id: 'col_report',
        name: 'Report',
        items: [_request('req_one', '/one')],
      );
      controller.collections = [collection];
      controller.selectCollection(collection);
      await controller.startRun();
      final run = controller.run!;
      final expected =
          '${temp.path}${Platform.pathSeparator}'
          '${apiRunReportFileName(run.collectionName, startedAt: run.startedAt)}';
      expect(run.reportPath, expected);

      File(expected).deleteSync();
      File(expected).writeAsStringSync('previous run');
      run.reportPath = null;
      final path = await controller.exportRunReport();
      expect(path, endsWith('-1.json'));
      expect(File(expected).readAsStringSync(), 'previous run');
      expect(jsonDecode(File(path).readAsStringSync())['summary']['passed'], 1);
    });

    test('exports JUnit and SARIF files for CI', () async {
      final collection = ApiCollection(
        id: 'col_ci',
        name: 'CI',
        items: [
          _request(
            'req_ci',
            '/one',
            tests: [
              ApiAssertion(
                type: ApiAssertionType.status,
                operator: ApiAssertionOperator.equals,
                expected: '500',
              ),
            ],
          ),
        ],
      );
      controller.collections = [collection];
      controller.selectCollection(collection);
      await controller.startRun();

      final junitPath = await controller.exportRunReport(
        format: ApiRunReportFormat.junit,
      );
      expect(junitPath, endsWith('.xml'));
      final junit = File(junitPath).readAsStringSync();
      expect(junit, contains('<testsuite'));
      expect(junit, contains('<testcase'));

      final sarifPath = await controller.exportRunReport(
        format: ApiRunReportFormat.sarif,
      );
      expect(sarifPath, endsWith('.sarif'));
      final sarif = jsonDecode(File(sarifPath).readAsStringSync());
      expect(sarif['version'], '2.1.0');
      expect(sarif['runs'], isA<List>());
    });

    test('report redacts secrets and auth/cookie text', () async {
      final run = ApiCollectionRun(
        collectionId: 'col',
        collectionName: 'Report',
        folderId: null,
        folderName: null,
        requestCount: 1,
        iterations: 1,
        dataFileName: 'data.csv',
        startedAt: DateTime.utc(2026),
        expectedRows: 1,
      );
      final row =
          ApiRunRow(
              iteration: 1,
              requestId: 'req',
              name: 'Login',
              method: 'POST',
              url: 'https://api.test/login?key=resolved-secret',
            )
            ..done = true
            ..status = 200
            ..durationMs = 12
            ..error = 'Authorization: Bearer abc123'
            ..assertions = const [
              ApiTestResult(
                assertionId: 'a',
                name: 'Token',
                passed: false,
                expected: 'ok',
                actual: '{"password":"hunter2"}',
                description: 'body contains token',
              ),
            ]
            ..extractions = const [
              ApiExtractionResult(
                name: 'accessToken',
                source: ApiExtractionSource.json,
                path: r'$.accessToken',
                found: true,
                value: 'extracted-secret',
              ),
              ApiExtractionResult(
                name: 'id',
                source: ApiExtractionSource.json,
                path: r'$.id',
                found: true,
                value: '42',
              ),
            ]
            ..missingVariables = const ['missing'];
      run.rows.add(row);

      final report = jsonEncode(run.toJson(secrets: const ['resolved-secret']));
      expect(report, isNot(contains('resolved-secret')));
      expect(report, isNot(contains('abc123')));
      expect(report, isNot(contains('hunter2')));
      expect(report, isNot(contains('extracted-secret')));
      expect(report, isNot(contains('Authorization: Bearer')));
      expect(report, contains('"value":"42"'));
      expect(report, contains('"missing_variables"'));
      // Request headers/body are never copied into a report.
      expect(report, isNot(contains('"headers"')));
    });
  });

  test('exports JUnit XML and SARIF for CI', () {
    final run = ApiCollectionRun(
      collectionId: 'col',
      collectionName: 'Payments',
      folderId: null,
      folderName: null,
      requestCount: 1,
      iterations: 1,
      dataFileName: null,
      startedAt: DateTime.utc(2026, 12, 1, 12),
      expectedRows: 1,
    );
    final row =
        ApiRunRow(
            iteration: 1,
            requestId: 'req',
            name: 'create payment',
            method: 'POST',
            url: 'https://api.test/pay?token=secret',
            folderPath: 'Payments',
          )
          ..done = true
          ..status = 500
          ..durationMs = 12
          ..error = 'boom';
    row.assertions = const [
      ApiTestResult(
        assertionId: 'a1',
        name: 'status',
        passed: false,
        expected: '200',
        actual: '500',
      ),
    ];
    run.rows.add(row);

    final junit = run.toJUnitXml();
    expect(
      junit,
      contains('<testsuite name="Payments" tests="1" failures="1"'),
    );
    expect(junit, contains('<testcase classname="Payments / Payments"'));
    expect(junit, contains('create payment'));
    expect(junit, contains('boom'));
    expect(junit, contains('expected 200, got 500'));

    final sarif = jsonDecode(run.toSarif()) as Map<String, dynamic>;
    expect(sarif['version'], '2.1.0');
    final results = (sarif['runs'] as List).single['results'] as List;
    expect(results, hasLength(2));
    expect(results.first['ruleId'], 'htk-api-run-request');
    expect(
      (sarif['runs'] as List).single['invocations'][0]['executionSuccessful'],
      isFalse,
    );
    expect(junit, isNot(contains('secret')));
    expect(run.toSarif(), isNot(contains('secret')));

    expect(
      apiRunReportFileName(
        'Payments',
        startedAt: DateTime.utc(2026, 12, 1, 12, 0, 0),
        format: ApiRunReportFormat.junit,
      ),
      endsWith('.xml'),
    );
    expect(
      apiRunReportFileName(
        'Payments',
        startedAt: DateTime.utc(2026, 12, 1, 12, 0, 0),
        format: ApiRunReportFormat.sarif,
      ),
      endsWith('.sarif'),
    );
  });
}
