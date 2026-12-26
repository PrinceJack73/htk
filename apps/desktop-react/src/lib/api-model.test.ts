import { describe, expect, it } from 'vitest';
import type { ApiCollectionDocument } from '@shared/contract';
import {
  addFolderToCollection,
  addRequestToCollection,
  buildSendDocument,
  buildSendDocumentWithContext,
  collectionToDocument,
  findRequest,
  inferKeyValueDataType,
  keyValueDataTypeValid,
  moveItemInCollection,
  normalizeRawBodyType,
  parseAuth,
  requestAutoHeaders,
  parseCollection,
  parseKeyValuesBulk,
  removeItemFromCollection,
  requestFromHistoryDocument,
  resolveRequestStrings,
  serializeKeyValuesForBulk,
  splitUrlQuery,
  updateRequest,
  validateRequestForSend,
  type CollectionModel,
  type RequestModel,
} from './api-model';
import { apiPreviewVariables, apiBuildVariableScope } from './api/variables';

function docFrom(raw: Record<string, unknown>): ApiCollectionDocument {
  return {
    id: 'col_1',
    name: 'Test collection',
    document: JSON.stringify(raw),
    updatedAtUnixMs: 10,
  };
}

function sampleRaw(): Record<string, any> {
  return {
    version: 3,
    id: 'col_local',
    name: 'Test collection',
    custom_collection_flag: true,
    variables: [
      { key: 'host', value: 'api.test', enabled: true },
      { key: 'unused', value: 'no', enabled: false },
    ],
    auth: { type: 'bearer', token: 'collection-token' },
    items: [
      {
        type: 'request',
        id: 'req_1',
        name: 'Get thing',
        method: 'get',
        url: 'https://{{host}}/thing',
        custom_request_flag: 'keep',
        headers: [
          { key: 'X-Test', value: 'one', enabled: true },
          { name: 'X-Disabled', value: 'no', disabled: true },
        ],
        params: [
          { key: 'q', value: 'a b', enabled: true },
          { key: 'skip', value: 'nope', enabled: false },
        ],
        body: { mode: 'none', text: '', base64: '' },
        settings: {
          timeout_ms: 1234,
          follow_redirects: false,
          max_redirects: 2,
          http_version: 'h2',
          verify_tls: true,
          cookies: false,
        },
        auth: { type: 'inherit' },
      },
    ],
  };
}


function makeBaseRequest(): RequestModel {
  const collection = parseCollection(
    docFrom({
      version: 3,
      name: 'Base',
      items: [{ type: 'request', id: 'base', name: 'Base', url: 'https://a.test' }],
    }),
  );
  return findRequest(collection, 'base')!;
}

describe('api model', () => {
  it('parses a collection document and resolves the request tree', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const request = findRequest(collection, 'req_1');
    expect(request).not.toBeNull();
    expect(request?.method).toBe('GET');
    expect(request?.headers).toHaveLength(2);
    expect(request?.headers[1].enabled).toBe(false);
    expect(request?.settings.timeoutMs).toBe(1234);
    expect(request?.settings.followRedirects).toBe(false);
  });

  it('builds the daemon RequestSpec with resolved variables, auth, params and context', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const request = findRequest(collection, 'req_1')!;
    const spec = buildSendDocument(collection, request);
    expect(spec.method).toBe('GET');
    expect(spec.url).toBe('https://api.test/thing?q=a%20b');
    expect(spec.headers).toEqual([
      { name: 'X-Test', value: 'one' },
      { name: 'Accept', value: '*/*' },
      { name: 'Accept-Encoding', value: 'gzip, deflate, br, zstd' },
      { name: 'Authorization', value: 'Bearer collection-token' },
    ]);
    expect(spec.settings).toMatchObject({
      timeout_ms: 1234,
      follow_redirects: false,
      max_redirects: 2,
      http_version: 'h2',
      cookies: false,
    });
    expect(spec.context_id).toBe('col_1');
  });

  it('updates a request while preserving unknown collection and request fields', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const updated = updateRequest(collection, 'req_1', (request) => ({
      ...request,
      method: 'POST',
      body: { ...request.body, mode: 'json', text: '{"a":1}' },
    }));
    const saved = JSON.parse(collectionToDocument(updated).document);
    expect(saved.custom_collection_flag).toBe(true);
    const request = saved.items[0];
    expect(request.custom_request_flag).toBe('keep');
    expect(request.method).toBe('POST');
    expect(request.body).toEqual({
      mode: 'json',
      text: '{"a":1}',
      base64: '',
    });

    const rebuilt = parseCollection({
      ...collectionToDocument(updated),
      document: JSON.stringify(saved),
    });
    const spec = buildSendDocument(rebuilt, findRequest(rebuilt, 'req_1')!);
    expect(spec.body).toEqual({
      mode: 'json',
      text: '{"a":1}',
      base64: '',
    });
    expect((spec.headers as { name: string }[]).some((h) => h.name === 'Content-Type')).toBe(
      true,
    );
  });

  it('creates GraphQL requests as POST with query, variables and operation envelope', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const added = addRequestToCollection(collection, 'GraphQL request', true);
    const request = added.request;
    expect(request.method).toBe('POST');
    expect(request.body.mode).toBe('graphql');
    expect(request.body.operationName).toBe('MyQuery');
    const edited = updateRequest(added.collection, request.id, (current) => ({
      ...current,
      url: 'https://api.test/graphql',
      body: {
        ...current.body,
        text: 'query Other($id: ID!) { viewer(id: $id) { id } }',
        graphqlVariables: '{"id": "7"}',
        operationName: 'Other',
      },
    }));
    const spec = buildSendDocument(
      edited,
      findRequest(edited, request.id)!,
    );
    expect(spec.method).toBe('POST');
    expect(spec.body.mode).toBe('graphql');
    expect(JSON.parse(String(spec.body.text))).toEqual({
      query: 'query Other($id: ID!) { viewer(id: $id) { id } }',
      variables: { id: '7' },
      operationName: 'Other',
    });
  });

  it('lists auto-generated headers and respects disabled or overridden defaults', () => {
    let collection = parseCollection(docFrom(sampleRaw()));
    let request = findRequest(collection, 'req_1')!;
    const initial = requestAutoHeaders(request, collection.auth);
    expect(initial.map((h) => [h.name, h.enabled, h.overridden])).toEqual([
      ['Accept', true, false],
      ['Accept-Encoding', true, false],
      ['Authorization', true, false],
    ]);
    expect(requestAutoHeaders(request, collection.auth, 'Bearer fresh').at(-1)).toEqual({
      name: 'Authorization',
      value: 'Bearer fresh',
      enabled: true,
      overridden: false,
    });
    collection = updateRequest(collection, 'req_1', (current) => ({
      ...current,
      disabledAutoHeaders: ['accept-encoding'],
      headers: [
        ...current.headers,
        { id: 'h_accept', key: 'Accept', value: 'application/json', enabled: true },
      ],
    }));
    request = findRequest(collection, 'req_1')!;
    const updated = requestAutoHeaders(request, collection.auth);
    expect(updated.find((h) => h.name === 'Accept')).toMatchObject({ overridden: true });
    expect(updated.find((h) => h.name === 'Accept-Encoding')).toMatchObject({ enabled: false });
    const spec = buildSendDocument(collection, request);
    expect(spec.headers).not.toContainEqual({ name: 'Accept', value: '*/*' });
    expect(spec.headers).not.toContainEqual({
      name: 'Accept-Encoding',
      value: 'gzip, deflate, br, zstd',
    });
    expect(spec.headers).toContainEqual({ name: 'Accept', value: 'application/json' });
    const doc = collectionToDocument(collection);
    expect(JSON.parse(doc.document).items[0].disabled_auto_headers).toEqual([
      'accept-encoding',
    ]);
    const rebuilt = parseCollection(doc);
    expect(findRequest(rebuilt, 'req_1')!.disabledAutoHeaders).toEqual([
      'accept-encoding',
    ]);
  });

  it('supports raw body types, content types and persistence', () => {
    expect(normalizeRawBodyType('application/javascript')).toBe('javascript');
    expect(normalizeRawBodyType('text/html')).toBe('html');
    expect(normalizeRawBodyType('unknown')).toBe('text');
    let collection = parseCollection(docFrom(sampleRaw()));
    collection = updateRequest(collection, 'req_1', (current) => ({
      ...current,
      body: {
        ...current.body,
        mode: 'raw',
        rawType: 'xml',
        text: '<root />',
      },
    }));
    const doc = collectionToDocument(collection);
    const saved = JSON.parse(doc.document);
    expect(saved.items[0].body.raw_type).toBe('xml');
    const rebuilt = parseCollection(doc);
    const request = findRequest(rebuilt, 'req_1')!;
    expect(request.body.rawType).toBe('xml');
    const spec = buildSendDocument(rebuilt, request);
    expect(spec.headers).toContainEqual({ name: 'Content-Type', value: 'application/xml' });
    expect(spec.body).toMatchObject({ mode: 'raw', text: '<root />' });
  });

  it('infers, validates and bulk-edits parameter types', () => {
    expect(inferKeyValueDataType('42')).toBe('Integer');
    expect(inferKeyValueDataType('-3.5')).toBe('Number');
    expect(inferKeyValueDataType('true')).toBe('Boolean');
    expect(inferKeyValueDataType('hello')).toBe('String');
    expect(inferKeyValueDataType('')).toBe('String');
    expect(keyValueDataTypeValid('42', 'Integer')).toBe(true);
    expect(keyValueDataTypeValid('4.2', 'Integer')).toBe(false);
    expect(keyValueDataTypeValid('4.2', 'Number')).toBe(true);
    expect(keyValueDataTypeValid('yes', 'Boolean')).toBe(false);
    expect(keyValueDataTypeValid('{{flag}}', 'Boolean')).toBe(true);

    const previous: RequestModel['params'] = [
      { id: 'p1', key: 'page', value: '1', enabled: true, dataType: 'Integer' },
      { id: 'p2', key: 'filter', value: 'active', enabled: false },
    ];
    expect(serializeKeyValuesForBulk(previous)).toBe(
      'page:1\n// filter:active',
    );
    const parsed = parseKeyValuesBulk(
      'page:2\nlimit:50\nurl:https://example.test/a:b\n// filter:active\nflag:true',
      previous,
    );
    expect(parsed.map((p) => [p.key, p.value, p.enabled, p.dataType])).toEqual([
      ['page', '2', true, 'Integer'],
      ['limit', '50', true, 'Integer'],
      ['url', 'https://example.test/a:b', true, 'String'],
      ['filter', 'active', false, 'String'],
      ['flag', 'true', true, 'Boolean'],
    ]);
    expect(parsed[0].id).toBe('p1');
    expect(parsed[3].id).toBe('p2');
    expect(() => parseKeyValuesBulk(':broken', [])).toThrow(/parameter name/);
  });

  it('persists parameter data types in collection JSON', () => {
    let collection = parseCollection(docFrom(sampleRaw()));
    collection = updateRequest(collection, 'req_1', (current) => ({
      ...current,
      params: current.params.map((param, index) => ({
        ...param,
        ...(index === 0 ? { dataType: 'Number' as const } : {}),
      })),
    }));
    const saved = JSON.parse(collectionToDocument(collection).document);
    expect(saved.items[0].params[0].data_type).toBe('Number');
    const rebuilt = parseCollection(docFrom(saved));
    expect(findRequest(rebuilt, 'req_1')!.params[0].dataType).toBe('Number');
  });

  it('creates gRPC requests that persist mode and schema fields in the collection', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const added = addRequestToCollection(collection, 'gRPC request', false, null, true);
    const request = added.request;
    expect(request.method).toBe('POST');
    expect(request.body.mode).toBe('grpc');
    expect(request.body.grpcMode).toBe('unary');
    expect(request.body.grpcCompression).toBe('identity');
    expect(request.body.grpcTls).toBe(true);
    expect(request.body.grpcRootCa).toBe('');
    expect(request.body.grpcClientCert).toBe('');
    expect(request.body.grpcClientKey).toBe('');
    expect(request.body.grpcServerName).toBe('');

    const edited = updateRequest(added.collection, request.id, (current) => ({
      ...current,
      url: 'https://api.test/demo.Greeter/SayHello',
      body: {
        ...current.body,
        text: '{"name":"Ada"}',
        grpcMode: 'bidi',
        grpcSchemaName: 'greeter.proto',
        grpcSchemaText: 'syntax = "proto3"; message HelloRequest { string name = 1; }',
        grpcMessageName: 'HelloRequest',
        grpcMetadata: 'x-tenant: demo',
        grpcCompression: 'gzip',
        grpcTransport: 'grpc-web-text',
        grpcTls: false,
        grpcRootCa: '/certs/ca.pem',
        grpcClientCert: '/certs/client.pem',
        grpcClientKey: '{{clientKey}}',
        grpcServerName: 'grpc.internal',
      },
    }));
    const doc = collectionToDocument(edited);
    const rawDoc = JSON.parse(doc.document) as Record<string, any>;
    const persistedRequest = rawDoc.items.find((item: any) => item.id === request.id);
    expect(persistedRequest.body).toMatchObject({
      mode: 'grpc',
      grpc_mode: 'bidi',
      grpc_schema_name: 'greeter.proto',
      grpc_message: 'HelloRequest',
      grpc_metadata: 'x-tenant: demo',
      grpc_compression: 'gzip',
      grpc_transport: 'grpc-web-text',
      grpc_tls: false,
      grpc_root_ca: '/certs/ca.pem',
      grpc_client_cert: '/certs/client.pem',
      grpc_client_key: '{{clientKey}}',
      grpc_server_name: 'grpc.internal',
    });
    const rebuilt = parseCollection(doc);
    const stored = findRequest(rebuilt, request.id)!;
    expect(stored.body).toMatchObject({
      mode: 'grpc',
      text: '{"name":"Ada"}',
      grpcMode: 'bidi',
      grpcSchemaName: 'greeter.proto',
      grpcMessageName: 'HelloRequest',
      grpcMetadata: 'x-tenant: demo',
      grpcCompression: 'gzip',
      grpcTransport: 'grpc-web-text',
      grpcTls: false,
      grpcRootCa: '/certs/ca.pem',
      grpcClientCert: '/certs/client.pem',
      grpcClientKey: '{{clientKey}}',
      grpcServerName: 'grpc.internal',
    });
    expect(stored.body.grpcSchemaText).toContain('message HelloRequest');
  });

  it('round-trips extended request fields, oauth auth, multipart bodies and comments', () => {
    const raw: Record<string, any> = {
      version: 3,
      id: 'col_x',
      name: 'Extended',
      auth: {
        type: 'oauth2',
        oauth_token_url: 'https://auth.test/token',
        oauth_client_id: 'client',
        oauth_client_secret: 'secret',
        oauth_scope: 'read',
        oauth_grant: 'refreshToken',
        oauth_refresh_token: 'refresh-1',
        oauth_last_refresh_at: '2026-01-01T00:00:00.000Z',
        oauth_access_token_expires_at: '2026-01-01T01:00:00.000Z',
        oauth_custom_token_params: [
          { id: 'cp1', key: 'audience', value: 'https://api.test', enabled: true },
          { key: 'off', value: '1', enabled: false },
        ],
        oauth_custom_token_headers: [
          { id: 'ch1', key: 'X-Tenant', value: 'demo', enabled: true },
        ],
      },
      items: [
        {
          type: 'request',
          id: 'req_x',
          name: 'Upload',
          method: 'POST',
          url: 'https://api.test/upload',
          headers: [{ key: 'X-A', value: '1', enabled: true }],
          params: [{ key: 'q', value: 'x', enabled: true }],
          body: {
            mode: 'multipart',
            multipart: {
              fields: [
                { id: 'mp1', name: 'title', value: 'hello', enabled: true, is_file: false },
                {
                  id: 'mp2',
                  name: 'photo',
                  path: '/tmp/a.png',
                  filename: 'a.png',
                  content_type: 'image/png',
                  is_file: true,
                  enabled: true,
                },
                { id: 'mp3', name: 'off', value: 'no', enabled: false },
              ],
            },
          },
          settings: {
            timeout_ms: 5000,
            follow_redirects: false,
            max_redirects: 0,
            http_version: 'h2',
            verify_tls: false,
            cookies: true,
            attach_local_cookie_jar: true,
          },
          auth: { type: 'apikey', api_key_name: 'X-Key', api_key_value: 'v', api_key_in: 'query' },
          variables: [{ key: 'reqVar', value: 'rv', enabled: true, secret: true }],
          tests: [
            { id: 'a1', name: 'ok', type: 'status', operator: 'equals', expected: '200', enabled: true },
            { id: 'a2', type: 'body', operator: 'jsonPathEquals', target: 'data.id', expected: '7', enabled: true },
          ],
          extract: [{ id: 'e1', name: 'token', source: 'json', path: 'data.token' }],
          comments: [
            { id: 'c1', author: 'Ada', text: 'Check this', created_at: '2026-02-03T04:05:06.000Z' },
          ],
          plugins: { request: ['p1', 'p1', ' '], response: ['p2'] },
          documentation: { summary: 'Upload a photo', operationId: 'upload' },
          graphql_schema_url: 'https://api.test/schema.graphql',
          custom_nested: { keep: true },
        },
      ],
    };
    const collection = parseCollection(docFrom(raw));
    expect(collection.auth.type).toBe('oauth2');
    expect(collection.auth.oauthGrant).toBe('refreshToken');
    expect(collection.auth.oauthRefreshToken).toBe('refresh-1');
    expect(collection.auth.oauthLastRefreshAt).toBe('2026-01-01T00:00:00.000Z');
    expect(collection.auth.oauthCustomTokenParams).toEqual([
      { id: 'cp1', key: 'audience', value: 'https://api.test', enabled: true },
      { id: undefined, key: 'off', value: '1', enabled: false },
    ]);
    expect(collection.auth.oauthCustomTokenHeaders).toEqual([
      { id: 'ch1', key: 'X-Tenant', value: 'demo', enabled: true },
    ]);
    const request = findRequest(collection, 'req_x')!;
    expect(request.body.mode).toBe('multipart');
    expect(request.body.multipart).toHaveLength(3);
    expect(request.body.multipart[1]).toMatchObject({
      name: 'photo',
      path: '/tmp/a.png',
      filename: 'a.png',
      contentType: 'image/png',
      isFile: true,
    });
    expect(request.settings).toMatchObject({
      timeoutMs: 5000,
      followRedirects: false,
      maxRedirects: 0,
      httpVersion: 'h2',
      verifyTls: false,
      attachLocalCookieJar: true,
    });
    expect(request.auth.type).toBe('apikey');
    expect(request.auth.apiKeyInHeader).toBe(false);
    expect(request.tests).toHaveLength(2);
    expect(request.tests[1].operator).toBe('jsonPathEquals');
    expect(request.extract[0]).toMatchObject({ name: 'token', source: 'json', path: 'data.token' });
    expect(request.comments[0]).toMatchObject({ author: 'Ada', text: 'Check this' });
    expect(request.requestPluginIds).toEqual(['p1']);
    expect(request.responsePluginIds).toEqual(['p2']);
    expect(request.documentation).toEqual({ summary: 'Upload a photo', operationId: 'upload' });
    expect(request.graphqlSchemaUrl).toBe('https://api.test/schema.graphql');
    expect(request.variables[0].secret).toBe(true);

    const saved = JSON.parse(collectionToDocument(collection).document);
    expect(saved.items[0].custom_nested).toEqual({ keep: true });
    expect(saved.items[0].variables[0].value).toBe('');
    expect(saved.items[0].variables[0].secret).toBe(true);
    expect(saved.items[0].body.multipart.fields[1]).toMatchObject({
      name: 'photo',
      path: '/tmp/a.png',
      content_type: 'image/png',
      is_file: true,
    });
    expect(saved.auth.oauth_refresh_token).toBe('refresh-1');
    expect(saved.auth.oauth_custom_token_params).toEqual([
      { id: 'cp1', key: 'audience', value: 'https://api.test', enabled: true },
      { key: 'off', value: '1', enabled: false },
    ]);
    expect(saved.auth.oauth_custom_token_headers).toEqual([
      { id: 'ch1', key: 'X-Tenant', value: 'demo', enabled: true },
    ]);
  });

  it('migrates legacy collection versions and defaults missing auth correctly', () => {
    const v1 = parseCollection(
      docFrom({
        version: 1,
        name: 'Legacy',
        items: [
          { type: 'request', id: 'r1', name: 'R', url: 'https://a.test', auth: { type: 'none' } },
        ],
      }),
    );
    expect(findRequest(v1, 'r1')!.auth.type).toBe('inherit');
    expect(v1.auth.type).toBe('session');

    const missingAuth = parseCollection(
      docFrom({ version: 3, name: 'NoAuth', items: [] }),
    );
    expect(missingAuth.auth.type).toBe('session');
  });

  it('parses Postman-style array auth and tolerant fields', () => {
    const auth = parseAuth({
      type: 'oauth2',
      oauth2: [
        { key: 'accessTokenUrl', value: 'https://auth.test/token' },
        { key: 'clientId', value: 'cid' },
        { key: 'clientSecret', value: 'cs' },
        { key: 'scope', value: 'a b' },
        { key: 'grant_type', value: 'password' },
        { key: 'username', value: 'u' },
        { key: 'password', value: 'p' },
        { key: 'refreshToken', value: 'rt' },
      ],
    });
    expect(auth).toMatchObject({
      type: 'oauth2',
      oauthTokenUrl: 'https://auth.test/token',
      oauthClientId: 'cid',
      oauthClientSecret: 'cs',
      oauthScope: 'a b',
      oauthGrant: 'password',
      username: 'u',
      password: 'p',
      oauthRefreshToken: 'rt',
    });
    const key = parseAuth({
      type: 'apikey',
      apikey: [
        { key: 'key', value: 'X-Api-Key' },
        { key: 'value', value: 'secret' },
        { key: 'in', value: 'query' },
      ],
    });
    expect(key).toMatchObject({
      type: 'apikey',
      apiKeyName: 'X-Api-Key',
      apiKeyValue: 'secret',
      apiKeyInHeader: false,
    });
  });

  it('resolves variable precedence, secrets, escaped variables and GraphQL persisted queries', () => {
    const collection = parseCollection(
      docFrom({
        version: 3,
        id: 'col_v',
        name: 'Vars',
        variables: [
          { key: 'host', value: 'collection.test', enabled: true },
          { key: 'scope', value: 'collection', enabled: true },
        ],
        items: [
          {
            type: 'request',
            id: 'r1',
            name: 'R',
            method: 'GET',
            url: 'https://{{host}}/{{scope}}/{{missing}}?keep=\\{{literal}}',
            headers: [
              { key: 'X-Secret', value: '{{secretVar}}', enabled: true },
              { key: 'X-Off', value: 'no', enabled: false },
            ],
            variables: [
              { key: 'scope', value: 'request', enabled: true },
              { key: 'secretVar', value: '', enabled: true, secret: true },
            ],
            body: { mode: 'graphql', text: 'query Q($id: ID!) { node(id: $id) { id } }', graphql_variables: '{"id":"{{scope}}"}', persisted_query_id: 'abcDEF_123', operation_name: '' },
          },
        ],
      }),
    );
    const request = findRequest(collection, 'r1')!;
    const built = buildSendDocumentWithContext(collection, request, {
      environment: {
        name: 'Staging',
        variables: [
          { key: 'host', value: 'env.test', enabled: true },
          { key: 'envOnly', value: 'e', enabled: true },
        ],
      },
      globals: { variables: [{ key: 'scope', value: 'globals', enabled: true }] },
      runVariables: { runVar: 'r' },
      resolvedSecrets: { secretVar: 'top-secret' },
    });
    expect(built.document.url).toBe(
      'https://env.test/request/{{missing}}?keep={{literal}}',
    );
    expect(built.document.headers).toContainEqual({ name: 'X-Secret', value: 'top-secret' });
    expect(built.scope.unresolved.has('missing')).toBe(true);
    expect(built.document.body.mode).toBe('graphql');
    expect(JSON.parse(String(built.document.body.text))).toEqual({
      extensions: { persistedQuery: { version: 1, sha256Hash: 'abcDEF_123' } },
      variables: { id: 'request' },
      operationName: 'Q',
    });
    const preview = apiPreviewVariables({
      request,
      collection,
      environment: {
        name: 'Staging',
        variables: [{ key: 'host', value: 'env.test', enabled: true }],
      },
      globals: { variables: [] },
    });
    expect(preview.host).toMatchObject({ value: 'env.test', source: 'environment', scopeLabel: 'Environment “Staging”' });
    expect(preview.secretVar.secret).toBe(true);
    expect(preview.secretVar.displayValue).toBe('••••');
    const scope = apiBuildVariableScope({ request, collection });
    expect(scope.resolve('{{scope}}')).toBe('request');
  });

  it('validates multipart and GraphQL requests before sending', () => {
    const collection = parseCollection(
      docFrom({
        version: 3,
        name: 'Validate',
        items: [
          {
            type: 'request',
            id: 'r1',
            name: 'Multipart',
            body: { mode: 'multipart', multipart: { fields: [] } },
          },
          {
            type: 'request',
            id: 'r2',
            name: 'File',
            body: {
              mode: 'multipart',
              multipart: { fields: [{ name: 'f', path: '', is_file: true }] },
            },
          },
          {
            type: 'request',
            id: 'r3',
            name: 'GQL',
            body: { mode: 'graphql', text: 'query { x }', graphql_variables: '{bad' },
          },
          {
            type: 'request',
            id: 'r4',
            name: 'GQLEmpty',
            body: { mode: 'graphql', text: '   ', graphql_variables: '{}' },
          },
        ],
      }),
    );
    expect(validateRequestForSend(findRequest(collection, 'r1')!)).toMatch(/no enabled fields/i);
    expect(validateRequestForSend(findRequest(collection, 'r2')!)).toMatch(/no file path/i);
    expect(validateRequestForSend(findRequest(collection, 'r3')!)).toMatch(/not valid JSON/i);
    expect(validateRequestForSend(findRequest(collection, 'r4')!)).toMatch(/query is empty/i);
  });

  it('handles URL query splitting, moving and removing tree items, and history drafts', () => {
    const [base, params] = splitUrlQuery('https://api.test/a?x=1%202&flag#frag');
    expect(base).toBe('https://api.test/a#frag');
    expect(params.map((p) => [p.key, p.value])).toEqual([
      ['x', '1 2'],
      ['flag', ''],
    ]);
    let collection: CollectionModel = parseCollection(
      docFrom({
        version: 3,
        name: 'Tree',
        items: [
          { type: 'folder', id: 'f1', name: 'Folder', items: [] },
          { type: 'request', id: 'r1', name: 'Req', url: 'https://a.test' },
        ],
      }),
    );
    collection = addFolderToCollection(collection, 'Nested', 'f1').collection;
    const folder = collection.items.find((item) => item.kind === 'folder')!;
    const nested = folder.kind === 'folder' ? folder.items[0] : null;
    expect(nested?.kind).toBe('folder');
    collection = addRequestToCollection(collection, 'In folder', false, (nested as any).id).collection;
    collection = moveItemInCollection(collection, 'r1', 'f1');
    const movedFolder = collection.items.find((item) => item.id === 'f1');
    expect(movedFolder?.kind === 'folder' && movedFolder.items.some((i) => i.id === 'r1')).toBe(true);
    collection = removeItemFromCollection(collection, 'r1');
    expect(findRequest(collection, 'r1')).toBeNull();

    const req: RequestModel = {
      ...makeBaseRequest(),
      url: 'https://a.test/path?q=1',
      name: 'Old',
    };
    const doc = JSON.stringify({
      method: 'POST',
      url: 'https://a.test/path?q=1',
      headers: [{ name: 'H', value: 'V', enabled: true }],
      body: { mode: 'json', text: '{"a":1}' },
    });
    const history = requestFromHistoryDocument(doc);
    expect(history.request?.method).toBe('POST');
    expect(history.request?.headers[0].key).toBe('H');
    expect(history.request?.params[0]).toEqual({ key: 'q', value: '1', enabled: true });
    expect(req.name).toBe('Old');
    expect(resolveRequestStrings(req, (v) => v.replace('a.test', 'b.test')).url).toBe(
      'https://b.test/path?q=1',
    );
  });

});
