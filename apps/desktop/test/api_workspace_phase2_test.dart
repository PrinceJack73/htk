import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/api_environment_store.dart';
import 'package:htk_desktop/src/api/api_models.dart';
import 'package:htk_desktop/src/api/api_secrets.dart';
import 'package:htk_desktop/src/api/api_workspace.dart';
import 'package:htk_desktop/src/api/openapi.dart';
import 'package:htk_desktop/src/daemon/htk_client.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart' as proto;

class _FakeApiClient implements CaptureClient {
  final List<String> sentDocuments = [];
  final Map<String, proto.ApiSendResponse> responses = {};

  @override
  Future<proto.ApiSendResponse> sendApiRequest(String document) async {
    sentDocuments.add(document);
    final decoded = jsonDecode(document) as Map;
    final url = decoded['url'] as String? ?? '';
    return responses[url] ??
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

void main() {
  late Directory temp;
  late ApiEnvironmentStore store;
  late MemorySecretStore secrets;
  late _FakeApiClient client;
  late ApiWorkspaceController controller;

  setUp(() {
    temp = Directory.systemTemp.createTempSync('htk-api-workspace');
    store = ApiEnvironmentStore(
      directory: '${temp.path}/api-environments',
      globalsPath: '${temp.path}/api-globals.json',
    );
    secrets = MemorySecretStore();
    client = _FakeApiClient();
    controller = ApiWorkspaceController(
      downloadDirectory: temp.path,
      secretStore: secrets,
      environmentStore: store,
    );
    controller.setClient(client, connected: true);
  });

  tearDown(() {
    controller.dispose();
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  test(
    'send resolves variables and secrets, adds context and cookies',
    () async {
      await controller.saveGlobals(
        ApiGlobals(
          variables: [ApiVariable(key: 'host', value: 'global.test')],
        ),
      );
      final environment = ApiEnvironment(
        name: 'Local',
        variables: [
          ApiVariable(key: 'host', value: 'env.test'),
          ApiVariable(key: 'token', value: 's3cret', secret: true),
          ApiVariable(key: 'unused', value: 'x'),
        ],
      );
      await controller.saveEnvironment(environment);
      controller.selectEnvironment(environment.id);

      final collection = ApiCollection(
        id: 'col_1',
        name: 'Payments',
        variables: [
          ApiKeyValue(key: 'host', value: 'collection.test'),
          ApiKeyValue(key: 'path', value: 'v1/pay'),
        ],
        items: [
          ApiRequest(
            id: 'req_1',
            spec: ApiRequestSpec(
              method: 'GET',
              url: 'https://{{host}}/{{path}}/{{missing}}',
              headers: [ApiKeyValue(key: 'X-Token', value: '{{token}}')],
            ),
          ),
        ],
      );
      controller.collections = [collection];
      controller.selectedCollectionId = collection.id;
      final request = collection.requests.single;

      await controller.send(request, collection);
      final sent = jsonDecode(client.sentDocuments.single) as Map;
      expect(sent['url'], 'https://env.test/v1/pay/{{missing}}');
      expect(
        ((sent['headers'] as List).cast<Map>()).singleWhere(
          (h) => h['name'] == 'X-Token',
        )['value'],
        's3cret',
      );
      expect(sent['context_id'], 'col_1');
      expect((sent['settings'] as Map)['cookies'], isTrue);
      expect(controller.variableWarnings.join('\n'), contains('{{missing}}'));

      // The secret file must not contain the plaintext value.
      final file = File(store.pathFor(environment.id)).readAsStringSync();
      expect(file, isNot(contains('s3cret')));
      expect(
        await secrets.read(_envAccount(environment.id, 'token')),
        's3cret',
      );
    },
  );

  test(
    'OpenAPI import creates only a collection environment, not globals',
    () async {
      const document = '''
openapi: 3.0.3
info: {title: SadaHisab POS, version: 0.1.0}
servers:
  - url: "{baseUrl}"
    variables:
      baseUrl:
        default: http://localhost:5000/api
paths:
  /health:
    get:
      responses:
        200: {description: ok}
''';
      final result = importOpenApi(document);
      await controller.saveImportedOpenApi(result);

      expect(controller.collections, hasLength(1));
      expect(controller.collections.single.variables, isEmpty);
      expect(controller.globals.variables, isEmpty);
      expect(controller.environments, hasLength(1));
      final environment = controller.environments.single;
      expect(environment.name, 'SadaHisab POS');
      expect(environment.variables.single.key, 'baseUrl');
      expect(environment.variables.single.value, 'http://localhost:5000/api');
      expect(controller.activeEnvironmentId, environment.id);

      // Re-importing reuses the environment and preserves edited values.
      environment.variables.single.value = 'http://edited:5000/api';
      await controller.saveEnvironment(environment);
      await controller.saveImportedOpenApi(importOpenApi(document));
      expect(controller.environments, hasLength(1));
      expect(
        controller.environments.single.variables.single.value,
        'http://edited:5000/api',
      );
      expect(controller.globals.variables, isEmpty);
    },
  );

  test(
    'OpenAPI import cleans default global duplicates and keeps custom',
    () async {
      const document = '''
openapi: 3.0.3
info: {title: SadaHisab POS, version: 0.1.0}
servers:
  - url: "{baseUrl}"
    variables:
      baseUrl:
        default: http://localhost:5000/api
paths:
  /health:
    get:
      responses:
        200: {description: ok}
''';
      await controller.saveGlobals(
        ApiGlobals(
          variables: [
            ApiVariable(key: 'baseUrl', value: 'http://localhost:5000/api'),
            ApiVariable(key: 'other', value: 'keep'),
          ],
        ),
      );
      await controller.saveImportedOpenApi(importOpenApi(document));
      expect(controller.globals.variables.map((v) => v.key), ['other']);

      await controller.saveGlobals(
        ApiGlobals(
          variables: [
            ApiVariable(key: 'baseUrl', value: 'https://custom.test'),
          ],
        ),
      );
      await controller.saveImportedOpenApi(importOpenApi(document));
      expect(controller.globals.variables.single.value, 'https://custom.test');
    },
  );

  test(
    'legacy duplicate globals are cleaned and sole environment adopted',
    () async {
      final env = ApiEnvironment(
        name: 'SadaHisab POS',
        variables: [
          ApiVariable(key: 'baseUrl', value: 'http://192.168.1.10:5000/api'),
        ],
      );
      await store.save(env);
      await store.saveGlobals(
        ApiGlobals(
          variables: [
            ApiVariable(
              id: env.variables.single.id,
              key: 'baseUrl',
              value: 'http://localhost:5000/api',
            ),
            ApiVariable(key: 'keep', value: 'yes'),
          ],
        ),
      );

      final loaded = ApiWorkspaceController(
        environmentStore: store,
        secretStore: secrets,
      );
      addTearDown(loaded.dispose);
      await loaded.loadLocalVariables();

      expect(loaded.globals.variables.map((v) => v.key), ['keep']);
      expect(loaded.activeEnvironmentId, env.id);
      expect(await store.loadActiveEnvironmentId(), env.id);
      final disk =
          jsonDecode(File(store.globalsPath).readAsStringSync()) as Map;
      expect((disk['variables'] as List).length, 1);
    },
  );

  test(
    'selected environment is restored after recreating the controller',
    () async {
      final environment = await controller.createEnvironment('SadaHisab');
      expect(controller.activeEnvironmentId, environment.id);

      final restored = ApiWorkspaceController(
        environmentStore: store,
        secretStore: secrets,
      );
      addTearDown(restored.dispose);
      await restored.loadLocalVariables();
      expect(restored.activeEnvironmentId, environment.id);

      restored.selectEnvironment(null);
      final cleared = ApiWorkspaceController(
        environmentStore: store,
        secretStore: secrets,
      );
      addTearDown(cleared.dispose);
      await cleared.loadLocalVariables();
      expect(cleared.activeEnvironmentId, isNull);
    },
  );

  test('precedence is request → environment → collection → globals', () async {
    await controller.saveGlobals(
      ApiGlobals(
        variables: [ApiVariable(key: 'v', value: 'globals')],
      ),
    );
    final environment = ApiEnvironment(
      name: 'Env',
      variables: [ApiVariable(key: 'v', value: 'environment')],
    );
    await controller.saveEnvironment(environment);
    controller.selectEnvironment(environment.id);
    final collection = ApiCollection(
      id: 'col_1',
      variables: [ApiKeyValue(key: 'v', value: 'collection')],
      items: [
        ApiRequest(
          id: 'req_1',
          spec: ApiRequestSpec(url: 'https://api.test/{{v}}'),
          variables: [ApiVariable(key: 'v', value: 'request')],
        ),
      ],
    );
    await controller.send(collection.requests.single, collection);
    final sent = jsonDecode(client.sentDocuments.single) as Map;
    expect(sent['url'], 'https://api.test/request');
  });

  test(
    'collection auth variables resolve before the header is built',
    () async {
      final environment = ApiEnvironment(
        name: 'Env',
        variables: [ApiVariable(key: 'token', value: 'collection-token')],
      );
      await controller.saveEnvironment(environment);
      controller.selectEnvironment(environment.id);
      final collection = ApiCollection(
        id: 'col_1',
        auth: ApiAuth(type: ApiAuthType.bearer, token: '{{token}}'),
        items: [
          ApiRequest(
            id: 'req_1',
            spec: ApiRequestSpec(url: 'https://api.test/v1'),
          ),
        ],
      );
      await controller.send(collection.requests.single, collection);
      final sent = jsonDecode(client.sentDocuments.single) as Map;
      expect(
        ((sent['headers'] as List).cast<Map>()).singleWhere(
          (h) => h['name'] == 'Authorization',
        )['value'],
        'Bearer collection-token',
      );
    },
  );

  test('a missing secret is a warning, never a silent empty value', () async {
    final environment = ApiEnvironment(
      name: 'Env',
      variables: [ApiVariable(key: 'token', secret: true)],
    );
    await controller.saveEnvironment(environment);
    controller.selectEnvironment(environment.id);
    final collection = ApiCollection(
      id: 'col_1',
      items: [
        ApiRequest(
          id: 'req_1',
          spec: ApiRequestSpec(url: 'https://api.test/{{token}}'),
        ),
      ],
    );
    await controller.send(collection.requests.single, collection);
    final sent = jsonDecode(client.sentDocuments.single) as Map;
    expect(sent['url'], 'https://api.test/{{token}}');
    expect(controller.variableWarnings.single, contains('{{token}}'));
  });

  test('saving an environment masks secrets and stores them once', () async {
    final environment = ApiEnvironment(
      name: 'Local',
      variables: [
        ApiVariable(key: 'token', value: 'first', secret: true),
        ApiVariable(key: 'base', value: 'https://api.test'),
      ],
    );
    await controller.saveEnvironment(environment);
    expect(environment.variables.first.value, '');
    expect(await secrets.read(_envAccount(environment.id, 'token')), 'first');

    // An empty value on save keeps the existing Keychain item.
    await controller.saveEnvironment(environment);
    expect(await secrets.read(_envAccount(environment.id, 'token')), 'first');

    // Removing the variable deletes the stored secret.
    environment.variables.removeAt(0);
    await controller.saveEnvironment(environment);
    expect(await secrets.read(_envAccount(environment.id, 'token')), isNull);
  });

  test('Postman environment import creates a local environment', () async {
    final imported = await controller.importPostmanEnvironment('''
{"name": "Staging", "values": [
  {"key": "base", "value": "https://staging.test"},
  {"key": "token", "value": "ignored", "type": "secret"}
]}
''');
    expect(imported.name, 'Staging');
    expect(imported.variables.last.secret, isTrue);
    expect(imported.variables.last.value, '');
    expect(controller.environments.single.id, imported.id);
    expect(await secrets.read(_envAccount(imported.id, 'token')), 'ignored');
    expect(
      File(store.pathFor(imported.id)).readAsStringSync(),
      isNot(contains('ignored')),
    );
  });

  test(
    'OAuth token exchange runs before the request and is not persisted',
    () async {
      client.responses['https://auth.test/token'] = proto.ApiSendResponse(
        status: 200,
        body: utf8.encode(
          jsonEncode({'access_token': 'access-1', 'expires_in': 3600}),
        ),
      );
      final collection = ApiCollection(
        id: 'col_1',
        items: [
          ApiRequest(
            id: 'req_1',
            spec: ApiRequestSpec(url: 'https://api.test/v1'),
            auth: ApiAuth(
              type: ApiAuthType.oauth2,
              oauthTokenUrl: 'https://auth.test/token',
              oauthClientId: 'client',
              oauthClientSecret: 'secret',
            ),
          ),
        ],
      );
      await controller.send(collection.requests.single, collection);
      expect(client.sentDocuments.length, 2);
      final tokenRequest = jsonDecode(client.sentDocuments.first) as Map;
      expect(tokenRequest['url'], 'https://auth.test/token');
      final sent = jsonDecode(client.sentDocuments.last) as Map;
      expect(
        ((sent['headers'] as List).cast<Map>()).singleWhere(
          (h) => h['name'] == 'Authorization',
        )['value'],
        'Bearer access-1',
      );
      expect(controller.sendError, isNull);
      expect(controller.response!.status, 200);
    },
  );

  test('multipart validation reports missing files before sending', () async {
    final missing = '${temp.path}/does-not-exist.txt';
    final collection = ApiCollection(
      id: 'col_1',
      items: [
        ApiRequest(
          id: 'req_1',
          spec: ApiRequestSpec(
            method: 'POST',
            url: 'https://api.test/upload',
            body: ApiBody(
              mode: ApiBodyMode.multipart,
              multipart: [
                ApiMultipartField(name: 'file', path: missing, isFile: true),
              ],
            ),
          ),
        ),
      ],
    );
    await controller.send(collection.requests.single, collection);
    expect(client.sentDocuments, isEmpty);
    expect(controller.sendError, contains('does not exist'));

    final existing = File('${temp.path}/a.txt')..writeAsStringSync('hi');
    collection.requests.single.spec.body.multipart.single.path = existing.path;
    await controller.send(collection.requests.single, collection);
    expect(client.sentDocuments, isNotEmpty);
    final sent = jsonDecode(client.sentDocuments.single) as Map;
    expect((sent['body'] as Map)['mode'], 'multipart');
    expect(
      ((sent['body'] as Map)['multipart'] as Map)['fields'][0]['path'],
      existing.path,
    );
  });

  test('digest auth is sent in the auth object', () async {
    final collection = ApiCollection(
      id: 'col_1',
      items: [
        ApiRequest(
          id: 'req_1',
          spec: ApiRequestSpec(url: 'https://api.test/v1'),
          auth: ApiAuth(type: ApiAuthType.digest, username: 'u', password: 'p'),
        ),
      ],
    );
    await controller.send(collection.requests.single, collection);
    final sent = jsonDecode(client.sentDocuments.single) as Map;
    expect(sent['auth'], {'type': 'digest', 'username': 'u', 'password': 'p'});
  });
}

String _envAccount(String environmentId, String key) =>
    'api.environment.$environmentId.$key';
