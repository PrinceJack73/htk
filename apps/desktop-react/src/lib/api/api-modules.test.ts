import { describe, expect, it } from 'vitest';
import {
  parseCollection,
  buildSendDocumentWithContext,
  findRequest,
  addRequestToCollection,
  updateRequest,
  type CollectionModel,
} from '../api-model';
import {
  apiBuildVariableScope,
  apiPreviewVariables,
  apiSecretVariables,
  ApiVariableScope,
} from './variables';
import {
  buildJsonPathEqualsAssertion,
  buildStatusRangeAssertion,
  evaluateApiAssertions,
  evaluateApiExtractions,
  parseApiAssertion,
  parseApiExtraction,
  resolveApiJsonPath,
  validateApiJsonPathSyntax,
} from './assertions';
import {
  ApiCollectionRun,
  apiRunReportFileName,
  makeRunRow,
  parseApiRunData,
  redactApiRunText,
} from './runner';
import {
  apiNormalizeOrigins,
  apiOriginOfUrl,
  bearerHeaderValue,
  detectApiSessionTokens,
  normalizeApiBearerToken,
  sessionAllowsUrl,
  sessionFromCandidate,
  sessionFromMetadata,
  sessionMetadataJson,
} from './session';
import {
  effectiveGraphqlOperationName,
  loadGraphqlSchemaDocument,
  parseGraphqlOperations,
  parseGraphqlSdl,
  parseGraphqlSelection,
  persistedQueryIdError,
  schemaFromIntrospection,
  schemaToSdl,
  validateGraphqlQuery,
  validateGraphqlResponse,
  graphqlIntrospectionQuery,
} from './graphql';
import {
  createTeamBundleEnvelope,
  decryptTeamBundleEnvelope,
  TeamBundleException,
  parseTeamShareLink,
  teamBundleFileName,
  teamBundlePayloadFromJson,
} from './team-bundle';
import {
  GrpcFrameCodec,
  buildGrpcBidiOpenDocument,
  buildGrpcStreamDocument,
  compressGrpcMessage,
  decodeGrpcMessage,
  decodeMessage,
  decompressGrpcMessage,
  encodeGrpcClientFrame,
  encodeMessage,
  formatGrpcTimeout,
  messageTemplate,
  parseGrpcStatus,
  parseProtoSchema,
} from './grpc';
import { importPostmanCollection, encodePostmanCollection, exportPostmanCollection } from './importers/postman';
import {
  encodePostmanEnvironment,
  importPostmanEnvironment,
} from './importers/postman-environment';
import { importCurlCommands, looksLikeCurlDocument } from './importers/curl';
import { parseHttpFile } from './importers/http-file';
import { importHarCollection } from './importers/har';
import { importInsomniaExport } from './importers/insomnia';
import { importBrunoRequest } from './importers/bruno';
import { importRequestly } from './importers/requestly';
import { importOpenApi } from './importers/openapi';
import { detectApiImportFormat } from './importers/detect';
import { OpenApiContract } from './importers/openapi-contract';
import { buildSnippet } from './snippets';

function parseCollectionFixture(raw: Record<string, any>): CollectionModel {
  return parseCollection({
    id: 'col_fixture',
    name: String(raw.name ?? 'Fixture'),
    document: JSON.stringify(raw),
    updatedAtUnixMs: 0,
  });
}

describe('variable resolution', () => {
  const collection = parseCollectionFixture({
    version: 3,
    id: 'col_vars',
    name: 'Vars',
    variables: [
      { key: 'host', value: 'collection.test', enabled: true },
      { key: 'nested', value: 'https://{{host}}/api', enabled: true },
    ],
    items: [
      {
        type: 'request',
        id: 'req_vars',
        name: 'Vars',
        url: 'https://{{host}}/{{path}}',
        variables: [
          { key: 'path', value: 'users', enabled: true },
          { key: 'secret', value: '', enabled: true, secret: true },
        ],
      },
    ],
  });
  const request = findRequest(collection, 'req_vars')!;

  it('applies precedence request > environment > collection > globals and recursion', () => {
    const scope = apiBuildVariableScope({
      request,
      collection,
      environment: {
        name: 'Dev',
        variables: [
          { key: 'host', value: 'env.test', enabled: true },
          { key: 'count', value: '3', enabled: true },
        ],
      },
      globals: { variables: [{ key: 'g', value: 'global', enabled: true }] },
      resolvedSecrets: { secret: 's3cr3t' },
      runVariables: { path: 'from-run', run: 'yes' },
    });
    expect(scope.resolve('{{host}}{{path}}')).toBe('env.testusers');
    expect(scope.resolve('{{run}}')).toBe('yes');
    expect(scope.resolve('{{g}} {{run}} {{secret}}')).toBe('global yes s3cr3t');
    expect(scope.resolve('\\{{host}} {{unknown}}')).toBe('{{host}} {{unknown}}');
    expect(scope.unresolved.has('unknown')).toBe(true);
    expect(scope.warnings).toEqual([
      'Variable {{unknown}} is not defined; it was sent literally.',
    ]);
    expect(scope.secretNames.has('secret')).toBe(true);
  });

  it('handles recursive variables, cycles and preview masking', () => {
    const previews = apiPreviewVariables({
      request,
      collection,
      environment: {
        name: 'Prod',
        variables: [
          { key: 'secret', value: '', enabled: true, secret: true },
          { key: 'envSecret', value: '', enabled: true, secret: true },
        ],
      },
      globals: { variables: [] },
    });
    expect(previews.nested.value).toBe('https://collection.test/api');
    expect(previews.secret).toMatchObject({
      secret: true,
      displayValue: '••••',
      scopeLabel: 'Request',
    });
    expect(previews.envSecret).toMatchObject({
      secret: true,
      displayValue: '••••',
      scopeLabel: 'Environment “Prod”',
    });
    const cycle = new ApiVariableScope({
      values: { a: '{{b}}', b: '{{a}}' },
    });
    expect(cycle.resolve('{{a}}')).toBe('{{a}}');
    expect(cycle.unresolved.has('a')).toBe(true);
    const secrets = apiSecretVariables({ request, collection });
    expect(secrets.map((ref) => ref.accountKey)).toEqual(['secret']);
  });
});

describe('assertions and extractions', () => {
  const body = new TextEncoder().encode(
    JSON.stringify({ data: { items: [{ id: 7, name: 'seven' }], ok: true } }),
  );
  const headers = [{ key: 'Content-Type', value: 'application/json; charset=utf-8' }];

  it('evaluates status, range, duration, header, body and JSON paths', () => {
    const assertions = [
      parseApiAssertion({ id: 'a1', type: 'status', operator: 'equals', expected: 201 }),
      buildStatusRangeAssertion('2xx'),
      parseApiAssertion({ id: 'a3', type: 'duration', operator: 'atMost', expected: '500' }),
      parseApiAssertion({ id: 'a4', type: 'header', operator: 'contains', target: 'content-type', expected: 'json' }),
      parseApiAssertion({ id: 'a5', type: 'body', operator: 'jsonPathExists', target: 'data.items[0].id' }),
      buildJsonPathEqualsAssertion('data.items[0].id', 7),
      parseApiAssertion({ id: 'a7', type: 'contentType', operator: 'contains', expected: 'application/json' }),
      parseApiAssertion({ id: 'a8', type: 'body', operator: 'contains', expected: 'seven' }),
    ];
    const results = evaluateApiAssertions(assertions, {
      status: 201,
      durationMs: 120,
      headers,
      body,
      contentType: 'application/json',
    });
    expect(results.every((result) => result.passed)).toBe(true);
    const failing = evaluateApiAssertions(
      [
        parseApiAssertion({ type: 'status', operator: 'oneOf', expected: '200, 204' }),
        parseApiAssertion({ type: 'header', operator: 'exists', target: 'x-missing' }),
        parseApiAssertion({ type: 'body', operator: 'equalsJson', expected: '{"x":1}' }),
      ],
      { status: 201, durationMs: 100, headers, body, contentType: 'application/json' },
    );
    expect(failing.every((result) => result.failed)).toBe(true);
    expect(failing[2].description).toMatch(/does not structurally equal/i);
  });

  it('resolves the supported JSON-path subset and validates syntax', () => {
    const doc = { 'a b': [{ id: 1 }], user: { 'x-y': true } };
    expect(resolveApiJsonPath(doc, '$.a b[0].id').value).toBe(1);
    expect(resolveApiJsonPath(doc, '["a b"][0]["id"]').value).toBe(1);
    expect(resolveApiJsonPath(doc, 'user["x-y"]').value).toBe(true);
    expect(resolveApiJsonPath(doc, 'missing.path').found).toBe(false);
    expect(validateApiJsonPathSyntax('a..b')).toMatch(/empty key/);
    expect(validateApiJsonPathSyntax('items[abc]')).toMatch(/not a non-negative integer/);
    expect(validateApiJsonPathSyntax('items[0].id')).toBeNull();
  });

  it('evaluates extraction rules from JSON, headers and status', () => {
    const extractions = [
      parseApiExtraction({ id: 'e1', name: 'first', source: 'json', path: 'data.items[0].name' }),
      parseApiExtraction({ id: 'e2', name: 'ct', source: 'header', path: 'content-type' }),
      parseApiExtraction({ id: 'e3', name: 'status', source: 'status', path: '' }),
      parseApiExtraction({ id: 'e4', name: 'missing', source: 'json', path: 'data.nope' }),
    ];
    const results = evaluateApiExtractions(extractions, {
      status: 200,
      headers,
      body,
    });
    expect(results[0]).toMatchObject({ found: true, value: 'seven', failed: false });
    expect(results[1]).toMatchObject({ found: true, value: 'application/json; charset=utf-8' });
    expect(results[2]).toMatchObject({ found: true, value: '200' });
    expect(results[3]).toMatchObject({ found: false, failed: true });
    expect(results[3].error).toMatch(/was not found/);
  });
});

describe('runner', () => {
  it('parses CSV with quotes and JSON arrays with predictable columns', () => {
    const csv = parseApiRunData('id,name\n1,"Ada, A."\n2,"Line ""quoted"""\n', 'data.csv');
    expect(csv.columns).toEqual(['id', 'name']);
    expect(csv.rows).toEqual([
      { id: '1', name: 'Ada, A.' },
      { id: '2', name: 'Line "quoted"' },
    ]);
    const json = parseApiRunData('[{"id":1,"ok":true},{"id":2,"extra":null}]', 'data.json');
    expect(json.columns).toEqual(['id', 'ok', 'extra']);
    expect(json.rows[1]).toEqual({ id: '2', ok: '', extra: '' });
    expect(() => parseApiRunData('a,b\n1,2,3\n', 'data.csv')).toThrow(/header/);
    expect(() => parseApiRunData('{}', 'data.json')).toThrow(/array/);
  });

  it('formats redacted JSON, JUnit and SARIF reports', () => {
    const run = new ApiCollectionRun({
      collectionId: 'col_1',
      collectionName: 'Smoke',
      folderId: null,
      folderName: null,
      requestCount: 1,
      iterations: 1,
      dataFileName: null,
      startedAt: new Date('2026-01-02T03:04:05.000Z'),
      expectedRows: 1,
    });
    const row = makeRunRow({
      iteration: 1,
      requestId: 'r1',
      name: 'Login',
      method: 'POST',
      url: 'https://a.test/login?token=abc',
      totalAssertions: 1,
      totalExtractions: 1,
    });
    row.done = true;
    row.status = 200;
    row.durationMs = 50;
    row.assertions = [
      {
        assertionId: 'a1',
        name: 'status is 200',
        passed: true,
        expected: '200',
        actual: '200',
        description: 'status is 200',
        failed: false,
      },
    ];
    row.extractions = [
      {
        name: 'accessToken',
        source: 'json',
        path: 'data.accessToken',
        found: true,
        value: 'top-secret-value',
        error: '',
        failed: false,
        display: 'top-secret-value',
      },
    ];
    row.extracted = { accessToken: 'top-secret-value' };
    run.rows.push(row);
    run.finishedAt = new Date('2026-01-02T03:04:06.000Z');
    run.finished = true;
    const json = JSON.stringify(run.toJson(['top-secret-value']));
    expect(json).toContain('htk-api-run');
    expect(json).not.toContain('top-secret-value');
    expect(run.toJUnitXml(['top-secret-value'])).toContain('<testsuite name="Smoke"');
    const sarif = JSON.parse(run.toSarif([]));
    expect(sarif.version).toBe('2.1.0');
    expect(redactApiRunText('Authorization: Bearer abc', [])).toContain('••••');
    expect(apiRunReportFileName('My Collection', new Date('2026-01-02T03:04:05Z'), 'json')).toBe(
      'htk-run-my-collection-20260102-030405.json',
    );
  });
});

describe('importers', () => {
  it('imports Postman with tests, multipart bodies, comments and exports them back', () => {
    const doc = JSON.stringify({
      info: { name: 'PM', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      variable: [{ key: 'base', value: 'https://api.test' }],
      auth: { type: 'bearer', bearer: [{ key: 'token', value: 'tok' }] },
      item: [
        {
          name: 'Folder',
          item: [
            {
              name: 'Create',
              request: {
                method: 'POST',
                url: {
                  raw: '{{base}}/items?q=1',
                  host: ['{{base}}'],
                  path: ['items'],
                  query: [{ key: 'q', value: '1' }],
                },
                header: [{ key: 'Content-Type', value: 'application/json' }],
                body: { mode: 'raw', raw: '{"x":1}', options: { raw: { language: 'json' } } },
              },
              event: [
                {
                  listen: 'test',
                  script: {
                    type: 'text/javascript',
                    exec: [
                      'pm.test("ok", function () {',
                      '  pm.response.to.have.status(201);',
                      '  pm.expect(pm.response.json().id).to.eql(7);',
                      '  pm.response.to.have.header("X-Id");',
                      '});',
                    ],
                  },
                },
              ],
              description: 'Team comments',
              _htk_comments: [{ id: 'c1', author: 'Ada', text: 'Note', created_at: '2026-01-01T00:00:00Z' }],
            },
            {
              name: 'Upload',
              request: {
                method: 'POST',
                url: '{{base}}/upload',
                body: {
                  mode: 'formdata',
                  formdata: [
                    { key: 'name', value: 'demo', type: 'text' },
                    { key: 'file', type: 'file', src: '/tmp/x.txt', filename: 'x.txt' },
                  ],
                },
              },
            },
          ],
        },
        {
          name: 'GraphQL',
          request: {
            method: 'POST',
            url: '{{base}}/graphql',
            body: { mode: 'graphql', graphql: { query: 'query { x }', variables: { id: 1 } } },
          },
        },
      ],
    });
    const imported = importPostmanCollection(doc);
    const collection = imported.collection;
    expect(collection.name).toBe('PM');
    expect(collection.variables[0]).toMatchObject({ key: 'base', value: 'https://api.test' });
    expect(collection.auth.type).toBe('bearer');
    const folder = collection.items[0];
    expect(folder.kind).toBe('folder');
    if (folder.kind !== 'folder') throw new Error('expected folder');
    const create = folder.items[0];
    expect(create.kind).toBe('request');
    if (create.kind !== 'request') throw new Error('expected request');
    expect(create.body.mode).toBe('json');
    expect(create.params[0]).toMatchObject({ key: 'q', value: '1' });
    expect(create.tests).toHaveLength(3);
    expect(create.tests[0]).toMatchObject({ type: 'status', operator: 'equals', expected: '201' });
    expect(create.tests[1]).toMatchObject({ type: 'body', operator: 'jsonPathEquals', target: 'id' });
    expect(create.tests[2]).toMatchObject({ type: 'header', operator: 'exists', target: 'X-Id' });
    expect(create.comments[0]).toMatchObject({ author: 'Ada', text: 'Note' });
    const upload = folder.items[1];
    if (upload.kind !== 'request') throw new Error('expected request');
    expect(upload.body.mode).toBe('multipart');
    expect(upload.body.multipart[1]).toMatchObject({ name: 'file', path: '/tmp/x.txt', isFile: true });
    const gql = collection.items[1];
    if (gql.kind !== 'request') throw new Error('expected request');
    expect(gql.body.mode).toBe('graphql');
    expect(JSON.parse(gql.body.graphqlVariables)).toEqual({ id: 1 });

    const warnings: string[] = [];
    const exported = exportPostmanCollection(collection, warnings);
    expect(warnings).toEqual([]);
    expect((exported.item as unknown[]).length).toBe(2);
    const reimported = importPostmanCollection(encodePostmanCollection(collection));
    const folder2 = reimported.collection.items[0];
    if (folder2.kind !== 'folder') throw new Error('expected folder');
    const recreate = folder2.items[0];
    if (recreate.kind !== 'request') throw new Error('expected request');
    expect(recreate.comments[0].text).toBe('Note');
    expect(recreate.tests).toHaveLength(3);
    expect(recreate.tests.map((test) => [test.type, test.operator, test.target])).toEqual([
      ['status', 'equals', ''],
      ['body', 'jsonPathEquals', 'id'],
      ['header', 'exists', 'X-Id'],
    ]);
  });

  it('imports environments and Postman environment exports while masking secrets', () => {
    const imported = importPostmanEnvironment(
      JSON.stringify({
        name: 'Local',
        values: [
          { key: 'host', value: 'localhost', type: 'default', enabled: true },
          { key: 'token', value: 'shh', type: 'secret', enabled: true },
        ],
      }),
    );
    expect(imported.environment.name).toBe('Local');
    expect(imported.environment.variables[1].secret).toBe(true);
    const exported = JSON.parse(encodePostmanEnvironment(imported.environment));
    expect(exported.values[1]).toMatchObject({ key: 'token', value: '', type: 'secret' });
    expect(() => importPostmanEnvironment('{}')).toThrow(/values/);
  });

  it('imports cURL commands with options, forms and auth', () => {
    const script = `
# fetch users
curl -X POST 'https://api.test/users?x=1' \\
  -H 'Authorization: Bearer tok' \\
  -H 'Content-Type: application/json' \\
  -u 'ada:secret' \\
  --data-raw '{"name":"Ada"}' \\
  --max-time 2 --max-redirs 3 -k -L --http2
curl https://api.test/form -F 'field=value' -F 'file=@/tmp/a.txt;type=text/plain;filename=a.txt'
`;
    expect(looksLikeCurlDocument(script)).toBe(true);
    const result = importCurlCommands(script);
    expect(result.collection.items).toHaveLength(2);
    const first = result.collection.items[0];
    if (first.kind !== 'request') throw new Error('expected request');
    expect(first.name).toBe('fetch users');
    expect(first.method).toBe('POST');
    expect(first.url).toBe('https://api.test/users?x=1');
    expect(first.auth).toMatchObject({ type: 'basic', username: 'ada', password: 'secret' });
    expect(first.body.mode).toBe('json');
    expect(first.settings).toMatchObject({
      verifyTls: false,
      followRedirects: true,
      maxRedirects: 3,
      timeoutMs: 2000,
      httpVersion: 'h2',
    });
    const second = result.collection.items[1];
    if (second.kind !== 'request') throw new Error('expected request');
    expect(second.method).toBe('POST');
    expect(second.body.mode).toBe('multipart');
    expect(second.body.multipart[1]).toMatchObject({
      name: 'file',
      path: '/tmp/a.txt',
      contentType: 'text/plain',
      filename: 'a.txt',
      isFile: true,
    });
  });

  it('imports .http files with variables, names and JSON bodies', () => {
    const doc = `@base = https://api.test
### Get user
GET {{base}}/users/{{id}} HTTP/1.1
Accept: application/json

### Create user
POST {{base}}/users
Content-Type: application/json

{"name": "Ada"}
> {% client.test("ok", () => {}); %}
`;
    const result = parseHttpFile(doc, { fallbackName: 'Users' });
    expect(result.collection.name).toBe('Users');
    expect(result.collection.variables).toEqual([
      { key: 'base', value: 'https://api.test', enabled: true },
    ]);
    expect(result.collection.items).toHaveLength(2);
    const first = result.collection.items[0];
    if (first.kind !== 'request') throw new Error('expected request');
    expect(first.name).toBe('Get user');
    expect(first.url).toBe('https://api.test/users/{{id}}');
    expect(first.body.mode).toBe('none');
    const second = result.collection.items[1];
    if (second.kind !== 'request') throw new Error('expected request');
    expect(second.body).toMatchObject({ mode: 'json', text: '{"name": "Ada"}' });
  });

  it('imports HAR requests and skips hop-by-hop headers', () => {
    const har = JSON.stringify({
      log: {
        entries: [
          {
            request: {
              method: 'POST',
              url: 'https://api.test/items?a=1',
              headers: [
                { name: 'Host', value: 'api.test' },
                { name: 'Content-Type', value: 'application/json' },
                { name: ':authority', value: 'api.test' },
              ],
              queryString: [{ name: 'a', value: '1' }],
              cookies: [{ name: 'sid', value: 'abc' }],
              postData: { mimeType: 'application/json', text: '{"ok":true}' },
            },
            comment: 'Create item',
          },
        ],
      },
    });
    const result = importHarCollection(har);
    expect(result.collection.name).toBe('Imported HAR requests');
    const request = result.collection.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.name).toBe('Create item');
    expect(request.headers.map((h) => h.key)).toEqual(['Content-Type', 'Cookie']);
    expect(request.headers[1].value).toBe('sid=abc');
    expect(request.body.mode).toBe('json');
    expect(request.params[0]).toMatchObject({ key: 'a', value: '1' });
  });

  it('imports Insomnia exports with folders, ordering and base environment', () => {
    const doc = JSON.stringify({
      _type: 'export',
      __export_format: 4,
      resources: [
        { _id: 'wrk', _type: 'workspace', name: 'Insomnia WS' },
        { _id: 'env', _type: 'environment', parentId: 'wrk', name: 'Base', data: { base: 'https://api.test', secretToken: 'hidden' } },
        { _id: 'f1', _type: 'request_group', parentId: 'wrk', name: 'Users', metaSortKey: 1 },
        {
          _id: 'r1',
          _type: 'request',
          parentId: 'f1',
          name: 'List',
          method: 'GET',
          url: '{{ _.base }}/users',
          headers: [{ name: 'Accept', value: 'application/json' }],
          metaSortKey: 1,
        },
        {
          _id: 'r2',
          _type: 'request',
          parentId: 'wrk',
          name: 'GraphQL',
          method: 'POST',
          url: '{{base}}/graphql',
          body: { mimeType: 'application/graphql', text: 'query { x }', graphqlVariables: '{"a":1}' },
        },
      ],
    });
    const result = importInsomniaExport(doc);
    expect(result.collection.name).toBe('Insomnia WS');
    expect(result.collection.variables).toEqual([
      { key: 'base', value: 'https://api.test', enabled: true },
      { key: 'secretToken', value: '', enabled: true },
    ]);
    expect(result.warnings.some((w) => w.includes('secretToken'))).toBe(true);
    expect(result.collection.items[0]).toMatchObject({ kind: 'folder', name: 'Users' });
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    const list = folder.items[0];
    if (list.kind !== 'request') throw new Error('expected request');
    expect(list.url).toBe('{{base}}/users');
    const gql = result.collection.items[1];
    if (gql.kind !== 'request') throw new Error('expected request');
    expect(gql.body.mode).toBe('graphql');
    expect(gql.body.graphqlVariables).toBe('{"a":1}');
  });

  it('imports Bruno .bru and OpenCollection YAML requests', () => {
    const bru = `meta {
  name: Get thing
  type: http
}

get {
  url: https://api.test/things/:id
  body: json
  auth: bearer
}

params:path {
  id: 42
}

headers {
  Accept: application/json
}

body:json {
  {
    "name": "demo"
  }
}

auth:bearer {
  token: abc
}
`;
    const result = importBrunoRequest(bru);
    const request = result.collection.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.name).toBe('Get thing');
    expect(request.url).toBe('https://api.test/things/42');
    expect(request.body.mode).toBe('json');
    expect(JSON.parse(request.body.text)).toEqual({ name: 'demo' });
    expect(request.auth).toMatchObject({ type: 'bearer', token: 'abc' });

    const yaml = `info:
  name: YAML request
  type: http
http:
  method: POST
  url: https://api.test/yaml
  headers:
    - name: Content-Type
      value: application/json
  body:
    type: json
    data:
      hello: world
settings:
  timeout: 4000
  followRedirects: false
`;
    const yamlResult = importBrunoRequest(yaml);
    const yamlRequest = yamlResult.collection.items[0];
    if (yamlRequest.kind !== 'request') throw new Error('expected request');
    expect(yamlRequest.name).toBe('YAML request');
    expect(yamlRequest.body.mode).toBe('json');
    expect(JSON.parse(yamlRequest.body.text)).toEqual({ hello: 'world' });
    expect(yamlRequest.settings).toMatchObject({ timeoutMs: 4000, followRedirects: false });
  });

  it('imports Requestly v1.1.0 and legacy v1.0.0 exports', () => {
    const current = JSON.stringify({
      meta: { version: '1.1.0' },
      records: [
        { id: 'c1', type: 'collection', name: 'My API', data: { variables: { base: { syncValue: 'https://api.test', isEnabled: true } } } },
        {
          id: 'f1',
          type: 'collection',
          name: 'Nested',
          parentId: 'c1',
        },
        {
          id: 'r1',
          type: 'api',
          parentId: 'c1',
          name: 'HTTP request',
          data: {
            type: 'http',
            request: {
              url: '{{base}}/items',
              method: 'POST',
              headers: [{ key: 'X-A', value: '1' }],
              queryParams: [{ key: 'q', value: 'a' }],
              body: { contentType: 'application/json', raw: '{"a":1}' },
            },
            auth: { type: 'bearer', token: 't', headerPrefix: 'Bearer' },
          },
        },
        {
          id: 'r2',
          type: 'api',
          parentId: 'f1',
          name: 'GQL',
          data: {
            type: 'graphql',
            request: {
              url: 'https://api.test/graphql',
              method: 'POST',
              query: 'query { x }',
              variables: { a: 1 },
              schemaSource: { kind: 'url', documentUrl: 'https://api.test/schema' },
            },
          },
        },
      ],
    });
    const result = importRequestly(current);
    expect(result.collections).toHaveLength(1);
    expect(result.collections[0].variables[0]).toMatchObject({ key: 'base', value: 'https://api.test' });
    const collection = result.collections[0];
    const httpReq = collection.items.find((item) => item.kind === 'request');
    if (!httpReq || httpReq.kind !== 'request') throw new Error('expected request');
    expect(httpReq.params[0]).toMatchObject({ key: 'q', value: 'a' });
    expect(httpReq.body).toMatchObject({ mode: 'json', text: '{"a":1}' });
    expect(httpReq.auth).toMatchObject({ type: 'bearer', token: 't' });
    const folder = collection.items.find((item) => item.kind === 'folder');
    if (!folder || folder.kind !== 'folder') throw new Error('expected folder');
    const gql = folder.items[0];
    if (gql.kind !== 'request') throw new Error('expected request');
    expect(gql.body.mode).toBe('graphql');
    expect(gql.body.graphqlVariables).toContain('"a": 1');
    expect(gql.graphqlSchemaUrl).toBe('https://api.test/schema');

    const legacy = JSON.stringify({
      schema_version: '1.0.0',
      records: [
        { id: 'c1', type: 'collection', name: 'Legacy' },
        {
          id: 'r1',
          type: 'api',
          collectionId: 'c1',
          name: 'Legacy req',
          data: {
            request: {
              method: 'GET',
              url: 'https://api.test/legacy/:id',
              pathVariables: [{ key: 'id', value: '9' }],
            },
            auth: { currentAuthType: 'BEARER_TOKEN', authConfigStore: { BEARER_TOKEN: { token: 'legacy-tok' } } },
          },
        },
      ],
    });
    const legacyResult = importRequestly(legacy);
    const legacyReq = legacyResult.collections[0].items[0];
    if (legacyReq.kind !== 'request') throw new Error('expected request');
    expect(legacyReq.url).toBe('https://api.test/legacy/9');
    expect(legacyReq.auth).toMatchObject({ type: 'bearer', token: 'legacy-tok' });
  });

  it('imports OpenAPI JSON and YAML with servers, tags, security, body examples and docs', () => {
    const yaml = `openapi: 3.0.3
info:
  title: Pet API
  version: 1.0.0
servers:
  - url: https://{env}.api.test/v1
    variables:
      env:
        default: prod
security:
  - bearerAuth: []
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
tags:
  - name: Pets
paths:
  /pets/{id}:
    parameters:
      - name: id
        in: path
        required: true
        schema:
          type: integer
          example: 7
    get:
      tags: [Pets]
      summary: Get pet
      operationId: getPet
      parameters:
        - name: X-Trace
          in: header
          required: false
          schema:
            type: string
        - name: expand
          in: query
          required: false
          schema:
            type: string
            default: full
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: object
                properties:
                  id: { type: integer }
    post:
      tags: [Pets]
      summary: Update pet
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                name: { type: string, example: Fido }
            example:
              name: Fido
      responses:
        '204': { description: No content }
`;
    expect(detectApiImportFormat(yaml)).toBe('openapi');
    const result = importOpenApi(yaml);
    expect(result.collection.name).toBe('Pet API');
    expect(result.collection.auth.type).toBe('bearer');
    expect(result.variables.map((v) => [v.key, v.value])).toEqual([
      ['baseUrl', 'https://prod.api.test/v1'],
      ['env', 'prod'],
    ]);
    expect(result.folderCount).toBe(1);
    expect(result.requestCount).toBe(2);
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    const get = folder.items[0];
    if (get.kind !== 'request') throw new Error('expected request');
    expect(get.url).toBe('{{baseUrl}}/pets/{{id}}');
    expect(get.variables[0]).toMatchObject({ key: 'id', value: '7' });
    expect(get.params[0]).toMatchObject({ key: 'expand', value: 'full', enabled: false });
    expect(get.headers).toContainEqual(expect.objectContaining({ key: 'X-Trace', enabled: false }));
    expect(get.documentation).toMatchObject({ summary: 'Get pet', operationId: 'getPet' });
    const post = folder.items[1];
    if (post.kind !== 'request') throw new Error('expected request');
    expect(post.body.mode).toBe('json');
    expect(JSON.parse(post.body.text)).toEqual({ name: 'Fido' });
    expect(post.headers).toContainEqual(
      expect.objectContaining({ key: 'Content-Type', value: 'application/json' }),
    );
    expect(() => importOpenApi('{"swagger":"2.0","info":{}}')).toThrow(/Swagger 2.0/);
  });

  it('validates captured requests against an OpenAPI contract', () => {
    const contract = OpenApiContract.parse(
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'Users' },
        paths: {
          '/users/{id}': {
            get: {
              parameters: [
                { name: 'id', in: 'path', required: true },
                { name: 'q', in: 'query', required: true },
                { name: 'X-Key', in: 'header', required: true },
              ],
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['id', 'name'],
                        properties: { id: { type: 'integer' }, name: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    );
    const bad = contract.validate({
      method: 'GET',
      url: 'https://api.test/users/7',
      status: 200,
      requestHeaders: {},
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"id":"nope"}',
    });
    expect(bad.matched).toBe(true);
    expect(bad.clean).toBe(false);
    expect(bad.findings.some((f) => f.title.includes('Missing required query parameter'))).toBe(true);
    expect(bad.findings.some((f) => f.title.includes('Missing required property'))).toBe(true);
    expect(bad.findings.some((f) => f.title === 'Unexpected type')).toBe(true);
    const badStatus = contract.validate({
      method: 'GET',
      url: 'https://api.test/users/7?q=x',
      status: 500,
      requestHeaders: { 'x-key': 'secret' },
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{}',
    });
    expect(badStatus.findings.some((f) => f.title === 'Status not documented')).toBe(true);
    const good = contract.validate({
      method: 'GET',
      url: 'https://api.test/users/7?q=x',
      status: 200,
      requestHeaders: { 'x-key': 'secret' },
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"id":7,"name":"Ada"}',
    });
    expect(good.clean).toBe(true);
  });

  it('detects import formats', () => {
    expect(detectApiImportFormat('{"info":{"name":"x"},"item":[]}')).toBe('postman');
    expect(detectApiImportFormat('{"openapi":"3.0.0"}')).toBe('openapi');
    expect(detectApiImportFormat('GET https://api.test')).toBe('httpFile');
    expect(detectApiImportFormat('curl https://api.test')).toBe('curl');
    expect(
      detectApiImportFormat(
        JSON.stringify({ log: { entries: [] } }),
      ),
    ).toBe('har');
    expect(
      detectApiImportFormat(
        JSON.stringify({ _type: 'export', resources: [{ _type: 'request' }] }),
      ),
    ).toBe('insomnia');
    expect(detectApiImportFormat('some random text')).toBeNull();
  });
});

describe('GraphQL', () => {
  it('parses operations, fragments and selection errors', () => {
    const doc = `
      fragment F on User { id }
      query First($id: ID!) { user(id: $id) { ...F } }
      mutation Second { update(input: {x: 1}) { ok } }
    `;
    const operations = parseGraphqlOperations(doc);
    expect(operations.map((op) => [op.type, op.name])).toEqual([
      ['query', 'First'],
      ['mutation', 'Second'],
    ]);
    const ambiguous = parseGraphqlSelection(doc);
    expect(ambiguous.canValidate).toBe(false);
    expect(ambiguous.error).toMatch(/declares 2 operations/);
    const selected = parseGraphqlSelection(doc, { operationName: 'First' });
    expect(selected.canValidate).toBe(true);
    expect(selected.fragments.F.typeCondition).toBe('User');
    const missing = parseGraphqlSelection(doc, { operationName: 'Nope' });
    expect(missing.error).toMatch(/no operation named 'Nope'/);
    expect(effectiveGraphqlOperationName('query Named { x }', '')).toBe('Named');
    expect(persistedQueryIdError('bad id')).toMatch(/spaces/);
    expect(persistedQueryIdError('abc_DEF-1')).toBeNull();
  });

  it('validates queries against a schema', () => {
    const schema = parseGraphqlSdl(`
      type Query {
        user(id: ID!): User
        ping: String
      }
      type User {
        id: ID!
        name: String
        role: Role
      }
      enum Role { ADMIN USER }
      input UserInput { name: String }
    `);
    const valid = validateGraphqlQuery({
      query: 'query Get($id: ID!) { user(id: $id) { id name role } }',
      operationName: 'Get',
      schema,
    });
    expect(valid.isValid).toBe(true);
    const findings = validateGraphqlQuery({
      query: 'query Bad { user(bad: 1) { id nope } ping { x } }',
      schema,
    }).findings;
    expect(findings.some((f) => f.code === 'unknown_argument')).toBe(true);
    expect(findings.some((f) => f.code === 'unknown_field')).toBe(true);
    expect(findings.some((f) => f.code === 'unexpected_selection')).toBe(true);
    const empty = validateGraphqlQuery({ query: '   ' });
    expect(empty.firstError?.code).toBe('empty_query');
  });

  it('loads SDL and introspection schemas and validates responses', async () => {
    const sdl = `
      schema { query: Root }
      """Root query"""
      type Root { hello(name: String = "world"): String! }
    `;
    const schema = parseGraphqlSdl(sdl);
    expect(schema.queryType).toBe('Root');
    expect(schema.types.Root.fields[0]).toMatchObject({
      name: 'hello',
      type: 'String!',
      parent: 'Root',
    });
    expect(schema.types.Root.fields[0].argValues[0]).toMatchObject({
      name: 'name',
      defaultValue: '"world"',
    });
    const viaDoc = await loadGraphqlSchemaDocument(sdl);
    expect(viaDoc.queryType).toBe('Root');
    expect(schemaToSdl(schema)).toContain('type Root');

    const introspection = {
      data: {
        __schema: {
          queryType: { name: 'Query' },
          mutationType: null,
          subscriptionType: null,
          types: [
            {
              kind: 'OBJECT',
              name: 'Query',
              fields: [
                {
                  name: 'ping',
                  args: [],
                  type: { kind: 'SCALAR', name: 'String' },
                },
              ],
            },
            {
              kind: 'SCALAR',
              name: 'String',
            },
          ],
        },
      },
    };
    const introspected = schemaFromIntrospection(introspection);
    expect(introspected.types.Query.fields[0].type).toBe('String');
    const introDoc = await loadGraphqlSchemaDocument(JSON.stringify(introspection));
    expect(introDoc.queryType).toBe('Query');
    expect(graphqlIntrospectionQuery).toContain('__schema');

    const ok = validateGraphqlResponse({
      status: 200,
      body: JSON.stringify({ data: { ping: 'pong' } }),
      schema: introspected,
      query: 'query { ping }',
    });
    expect(ok.severity).toBe('pass');
    const partial = validateGraphqlResponse({
      status: 200,
      body: JSON.stringify({ data: { ping: null }, errors: [{ message: 'boom', path: ['ping'] }] }),
    });
    expect(partial.severity).toBe('warning');
    expect(partial.findings[0].details[0]).toContain('boom');
    const bad = validateGraphqlResponse({ status: 500, body: 'not json' });
    expect(bad.findings.map((f) => f.code)).toEqual(['http_status', 'invalid_json']);
  });
});

describe('sessions', () => {
  it('normalizes origins and bearer tokens', () => {
    expect(apiOriginOfUrl('https://API.test:443/a')).toBe('https://api.test');
    expect(apiOriginOfUrl('http://api.test:8080/x')).toBe('http://api.test:8080');
    expect(apiOriginOfUrl('ftp://api.test')).toBeNull();
    expect(apiNormalizeOrigins(['https://api.test/', 'https://api.test:443', 'bad'])).toEqual([
      'https://api.test',
    ]);
    expect(normalizeApiBearerToken('  Bearer \n tok\u200ben  ')).toBe('token');
    expect(bearerHeaderValue('Bearer abc')).toBe('Bearer abc');
    expect(bearerHeaderValue('   ')).toBeNull();
  });

  it('detects and ranks body, cookie and redirect tokens with expiry', () => {
    const jwtPayload = btoa(JSON.stringify({ exp: 4102444800 }))
      .replace(/=+$/, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    const jwt = `aaa.${jwtPayload}.bbb`;
    const response = {
      status: 200,
      headers: [
        { name: 'Set-Cookie', value: 'session_id=opaque-session; Path=/; Max-Age=3600' },
        { name: 'Set-Cookie', value: 'csrf_token=no; Path=/' },
      ],
      redirectSetCookies: [{ name: 'Set-Cookie', value: `auth_token=${jwt}; Path=/` }],
      bodyBase64: btoa(
        JSON.stringify({
          access_token: 'opaque-access',
          refresh_token: 'ignored-refresh',
          nested: { expires_in: '1h', token: 'nested-token' },
        }),
      ),
    };
    const candidates = detectApiSessionTokens(response, {
      receivedAt: new Date('2026-01-01T00:00:00Z'),
    });
    expect(candidates.map((candidate) => [candidate.kind, candidate.path])).toEqual([
      ['body', 'access_token'],
      ['body', 'nested.token'],
      ['cookie', 'auth_token'],
      ['cookie', 'session_id'],
    ]);
    expect(candidates[0].expiresAt).toBeNull();
    expect(candidates[1].expiresAt).toBe('2026-01-01T01:00:00.000Z');
    expect(candidates[1].expirySource).toBe('body');
    expect(candidates[2].expirySource).toBe('jwt');
    expect(candidates[3].expiresAt).toBe('2026-01-01T01:00:00.000Z');
    expect(detectApiSessionTokens({ ...response, status: 401 })).toEqual([]);

    const session = sessionFromCandidate({
      collectionId: 'col_1',
      candidate: candidates[0],
      originUrl: 'https://api.test/',
    });
    expect(session.allowedOrigins).toEqual(['https://api.test']);
    expect(sessionAllowsUrl(session, 'https://api.test/me')).toBe(true);
    expect(sessionAllowsUrl(session, 'https://other.test/me')).toBe(false);
    const restored = sessionFromMetadata(
      'col_1',
      sessionMetadataJson(session),
      'opaque-access',
    );
    expect(restored.token).toBe('opaque-access');
    expect(restored.path).toBe('access_token');
  });
});

describe('team bundles', () => {
  it('encrypts and decrypts collections with PBKDF2 + AES-GCM', async () => {
    const collection = parseCollectionFixture({
      version: 3,
      id: 'col_bundle',
      name: 'Bundle',
      items: [
        { type: 'request', id: 'r1', name: 'Hello', url: 'https://api.test/hello' },
      ],
    });
    const envelope = await createTeamBundleEnvelope({
      collections: [collection],
      appVersion: '1.2.3',
      passphrase: 'correct horse battery staple',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      iterations: 1000,
    });
    const parsed = JSON.parse(envelope);
    expect(parsed.format).toBe('htk.team-bundle.encrypted');
    expect(parsed.kdf).toBe('PBKDF2-HMAC-SHA256');
    expect(parsed.cipher).toBe('AES-256-GCM');
    expect(envelope).not.toContain('Bundle');
    const payload = await decryptTeamBundleEnvelope(envelope, 'correct horse battery staple');
    expect(payload.appVersion).toBe('1.2.3');
    expect(payload.collections).toHaveLength(1);
    expect(payload.collections[0].name).toBe('Bundle');
    await expect(decryptTeamBundleEnvelope(envelope, 'wrong')).rejects.toBeInstanceOf(
      TeamBundleException,
    );
    expect(() => teamBundlePayloadFromJson({ format: 'wrong' })).toThrow(/not a team bundle payload/);
    expect(parseTeamShareLink('https://relay.test/team/s/abc123')).toEqual({
      relayUrl: 'https://relay.test/team',
      id: 'abc123',
      downloadUri: 'https://relay.test/team/s/abc123',
      shareLink: 'https://relay.test/team/s/abc123',
    });
    expect(teamBundleFileName(new Date('2026-12-04T10:00:00Z'))).toBe(
      'htk-team-bundle-20261204T100000Z.htkb',
    );
  });
});

describe('gRPC codec', () => {
  const proto = `
    syntax = "proto3";
    package demo;
    message Inner { string label = 1; }
    enum Color { RED = 0; GREEN = 1; }
    message Payload {
      string name = 1;
      int32 count = 2;
      bool active = 3;
      sint64 delta = 4;
      double ratio = 5;
      bytes data = 6;
      repeated int32 ids = 7;
      repeated string tags = 8;
      Inner inner = 9;
      Color color = 10;
      map<string, int32> scores = 11;
    }
    service Svc { rpc Call(Payload) returns (Payload); }
  `;

  it('parses proto schemas, builds templates and round-trips messages', () => {
    const schema = parseProtoSchema(proto);
    expect(schema.package).toBe('demo');
    expect(schema.message('Payload')?.fieldsByNumber[9].type).toBe('Inner');
    expect(schema.resolveEnum('Color')?.values.GREEN).toBe(1);
    const template = JSON.parse(messageTemplate(schema, 'Payload'));
    expect(template).toMatchObject({ name: '', count: 0, active: false, inner: { label: '' }, color: 'RED' });
    const value = {
      name: 'hello',
      count: -7,
      active: true,
      delta: -123456789,
      ratio: 1.5,
      data: btoa('bytes'),
      ids: [1, 2, 3],
      tags: ['a', 'b'],
      inner: { label: 'nested' },
      color: 'GREEN',
      scores: { a: 1, b: 2 },
    };
    const bytes = encodeMessage(schema, 'Payload', value);
    const decoded = decodeMessage(schema, 'Payload', bytes) as Record<string, any>;
    expect(decoded).toMatchObject({
      name: 'hello',
      count: -7,
      active: true,
      delta: -123456789,
      ratio: 1.5,
      data: btoa('bytes'),
      ids: [1, 2, 3],
      tags: ['a', 'b'],
      inner: { label: 'nested' },
      color: 'GREEN',
      scores: { a: 1, b: 2 },
    });
    expect(() => encodeMessage(schema, 'Payload', { unknown: 1 })).toThrow(/Unknown field/);
  });

  it('handles gRPC framing, chunking, compression and request documents', async () => {
    const schema = parseProtoSchema(proto);
    const bytes = encodeMessage(schema, 'Payload', { name: 'stream' });
    const codec = new GrpcFrameCodec();
    const frame = codec.encode(bytes, false);
    expect(frame[0]).toBe(0);
    const split = [...frame].map((byte) => new Uint8Array([byte]));
    const frames: ReturnType<GrpcFrameCodec['addChunk']> = [];
    for (const chunk of split) frames.push(...codec.addChunk(chunk));
    expect(frames).toHaveLength(1);
    expect(Array.from(frames[0].message)).toEqual(Array.from(bytes));
    expect(codec.pendingBytes).toBe(0);

    for (const compression of ['gzip', 'deflate'] as const) {
      const compressed = await compressGrpcMessage(compression, bytes);
      expect(compressed.length).not.toBe(0);
      const restored = await decompressGrpcMessage(compression, compressed);
      expect(Array.from(restored)).toEqual(Array.from(bytes));
    }
    const gzipFrame = await encodeGrpcClientFrame({
      schema,
      messageName: 'Payload',
      messageJson: '{"name":"zipped"}',
      compression: 'gzip',
    });
    expect(gzipFrame.frame[0]).toBe(1);

    const doc = JSON.parse(
      await buildGrpcStreamDocument({
        schema,
        messageName: 'Payload',
        url: 'https://grpc.test/demo.Svc/Call',
        messageJson: '{"name":"x"}',
        metadata: { authorization: 'Bearer t' },
        compression: 'identity',
        transport: 'auto',
      }),
    );
    expect(doc.method).toBe('POST');
    expect(doc.headers).toContainEqual({ name: 'content-type', value: 'application/grpc+proto' });
    expect(doc.headers).toContainEqual({ name: 'te', value: 'trailers' });
    expect(doc.headers).toContainEqual({ name: 'grpc-timeout', value: '60S' });
    expect(doc.headers).toContainEqual({ name: 'authorization', value: 'Bearer t' });
    expect(doc.body.mode).toBe('base64');
    expect(() =>
      buildGrpcBidiOpenDocument({ url: 'http://insecure.test/demo.Svc/Call' }),
    ).toThrow(/https/);
    const status = parseGrpcStatus(
      { 'grpc-encoding': 'identity' },
      { 'grpc-status': '0', 'grpc-message': 'ok%20then' },
    );
    expect(status).toMatchObject({ code: 0, message: 'ok then' });
    expect(decodeGrpcMessage('a%2Bb+c')).toBe('a+b+c');
    expect(formatGrpcTimeout(1500)).toBe('1500m');
  });
});

describe('snippets', () => {
  it('generates curl, fetch and python snippets', () => {
    const request = {
      method: 'POST',
      url: 'https://api.test/items',
      headers: { 'Content-Type': 'application/json', Host: 'api.test' },
      body: '{"a":1}',
    };
    expect(buildSnippet('curl', request)).toContain("curl -X POST 'https://api.test/items'");
    expect(buildSnippet('curl', request)).not.toContain('Host');
    expect(buildSnippet('fetch', request)).toContain('await fetch("https://api.test/items"');
    expect(buildSnippet('pythonRequests', request)).toContain('import requests');
    expect(buildSnippet('go', request)).toContain('package main');
  });
});
