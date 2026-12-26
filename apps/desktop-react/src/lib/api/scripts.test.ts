import { describe, expect, it, vi } from 'vitest';
import type { ApiSendResponse } from '@shared/contract';
import {
  emptyAuth,
  emptyScripts,
  makeNewRequest,
  parseCollection,
  collectionToDocument,
  type RequestModel,
} from '../api-model';
import { encodePostmanCollection, exportPostmanCollection, importPostmanCollection } from './importers/postman';
import { importRequestly } from './importers/requestly';
import {
  COLLECTION_SCRIPTS_UNTRUSTED_KEY,
  SCRIPT_RUN_REQUEST_MAX_DEPTH,
  applyScriptRuntimeOps,
  applyScriptVariableOps,
  collectionHasScripts,
  collectionScriptGuardMessage,
  collectionScriptsUntrusted,
  collectScriptSources,
  initialScriptRunRequestChain,
  nextScriptRunRequestTarget,
  replaceScriptTemplate,
  requestAncestorFolders,
  runApiScripts,
  scriptRequestFromDocument,
  withCollectionScriptsTrust,
  type ApiScriptRunInput,
  type ScriptSendRequest,
} from './scripts';
import { utf8ToBase64 } from './encoding';

function baseRequest(partial: Partial<RequestModel> = {}): RequestModel {
  return {
    ...makeNewRequest('Run', { method: 'GET', url: 'https://api.test/items?keep=1' }),
    id: 'req_1',
    ...partial,
  };
}

function baseResponse(partial: Partial<ApiSendResponse> = {}): ApiSendResponse {
  return {
    status: 200,
    headers: [{ name: 'content-type', value: 'application/json' }],
    bodyBase64: utf8ToBase64(JSON.stringify({ id: 7, name: 'Ada', items: [1, 2], ok: true })),
    trailers: [],
    durationMs: 42,
    finalUrl: 'https://api.test/items?keep=1',
    redirectCount: 0,
    protocol: 'http/1.1',
    error: '',
    redirectSetCookies: [],
    ...partial,
  };
}

function input(partial: Partial<ApiScriptRunInput> = {}): ApiScriptRunInput {
  return {
    phase: 'pre-request',
    scripts: [{ scope: 'request', name: 'Run', source: 'console.log("hello");' }],
    request: baseRequest(),
    variables: {
      environment: { id: 'env_1', name: 'Local', values: { base: 'https://api.test', token: 'env-token' } },
      collection: { collectionToken: 'collection-token' },
      globals: { globalToken: 'global-token' },
      request: { requestToken: 'request-token' },
      runtime: {},
      iteration: { row: '1' },
    },
    info: {
      requestId: 'req_1',
      requestName: 'Run',
      iteration: 1,
      iterationCount: 2,
      location: ['Collection', 'Run'],
    },
    sendRequest: vi.fn(),
    ...partial,
  };
}

describe('API scripts runtime', () => {
  it('runs pre-request scripts and applies request and variable mutations', async () => {
    const result = await runApiScripts(
      input({
        scripts: [
          {
            scope: 'request',
            name: 'Run',
            source: `
              console.log('pre', rq.request.method, rq.request.url.getHost());
              rq.request.method = 'post';
              rq.request.headers.add({ key: 'X-Trace', value: 'abc' });
              rq.request.headers.upsert({ key: 'Content-Type', value: 'application/json' });
              rq.request.url.query.add({ key: 'extra', value: '2' });
              rq.request.url.query.remove('keep');
              rq.request.body = { mode: 'raw', raw: '{"x":1}' };
              rq.request.authorizeUsing('bearer', { token: rq.environment.get('token') });
              rq.environment.set('fromPre', 'env-value');
              rq.collectionVariables.set('fromPre', 'collection-value');
              rq.globals.set('fromPre', 'global-value');
              rq.variables.set('runVar', 42);
              rq.variables.set('rowVar', 'from-iteration');
              pm.iterationData.set('row', '2');
              console.log('resolved', pm.variables.replaceIn('{{base}}/{{runVar}}/{{$guid}}'));
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.skipped).toBe(false);
    expect(result.request.method).toBe('POST');
    expect(result.request.url).toContain('extra=2');
    expect(result.request.url).not.toContain('keep=1');
    expect(result.request.headers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'X-Trace', value: 'abc', enabled: true }),
        expect.objectContaining({ key: 'Content-Type', value: 'application/json' }),
      ]),
    );
    expect(result.request.body.mode).toBe('raw');
    expect(result.request.body.text).toBe('{"x":1}');
    expect(result.request.auth).toMatchObject({ type: 'bearer', token: 'env-token' });
    expect(result.variables.environment).toEqual([
      { kind: 'set', key: 'fromPre', value: 'env-value' },
    ]);
    expect(result.variables.collection).toEqual([
      { kind: 'set', key: 'fromPre', value: 'collection-value' },
    ]);
    expect(result.variables.globals).toEqual([
      { kind: 'set', key: 'fromPre', value: 'global-value' },
    ]);
    expect(result.variables.runtime).toEqual([
      { kind: 'set', key: 'runVar', value: 42 },
      { kind: 'set', key: 'rowVar', value: 'from-iteration' },
    ]);
    expect(result.variables.iteration).toEqual([{ kind: 'set', key: 'row', value: '2' }]);
    expect(result.logs[0]).toMatchObject({ level: 'log', phase: 'pre-request', message: 'pre GET api.test' });
    expect(result.logs[1].message).toMatch(/resolved https:\/\/api\.test\/42\//);
  });

  it('supports collection and folder script order, skipRequest and auth updates', async () => {
    const collection = parseCollection({
      id: 'col_1',
      name: 'Scripts',
      updatedAtUnixMs: 1,
      document: JSON.stringify({
        version: 3,
        id: 'col_1',
        name: 'Scripts',
        scripts: { preRequest: 'console.log("collection");', postResponse: '' },
        items: [
          {
            type: 'folder',
            id: 'fld_1',
            name: 'Folder',
            scripts: { preRequest: 'console.log("folder");', postResponse: '' },
            items: [
              {
                type: 'request',
                id: 'req_1',
                name: 'Run',
                url: 'https://api.test/x',
                scripts: { preRequest: 'console.log("request"); rq.execution.skipRequest();' },
              },
            ],
          },
        ],
      }),
    });
    const folder = collection.items[0];
    if (folder.kind !== 'folder') throw new Error('folder expected');
    const request = folder.items[0];
    if (request.kind !== 'request') throw new Error('request expected');
    expect(requestAncestorFolders(collection, 'req_1').map((item) => item.name)).toEqual(['Folder']);
    const sources = collectScriptSources(collection, request, 'pre-request');
    expect(sources.map((source) => source.scope)).toEqual(['collection', 'folder', 'request']);
    const result = await runApiScripts(
      input({
        scripts: sources,
        request,
        info: {
          requestId: 'req_1',
          requestName: 'Run',
          iteration: 1,
          iterationCount: 1,
          location: ['Scripts', 'Folder', 'Run'],
        },
      }),
    );
    expect(result.skipped).toBe(true);
    expect(result.error).toBeNull();
    expect(result.logs.map((log) => log.scopeName)).toEqual(['Scripts', 'Folder', 'Run']);

    const auth = await runApiScripts(
      input({
        scripts: [
          {
            scope: 'request',
            name: 'Run',
            source: `
              rq.request.authorizeUsing({ type: 'basic', username: 'u', password: 'p' });
              console.log(rq.request.auth.type, rq.request.auth.parameters().get('username'));
            `,
          },
        ],
      }),
    );
    expect(auth.request.auth).toMatchObject({ type: 'basic', username: 'u', password: 'p' });
    expect(auth.logs[0].message).toBe('basic u');
  });

  it('evaluates post-response response object, pm.test/rq.test and expect assertions', async () => {
    const result = await runApiScripts(
      input({
        phase: 'post-response',
        response: baseResponse(),
        scripts: [
          {
            scope: 'request',
            name: 'Run',
            source: `
              console.log('status', rq.response.code, rq.response.status, rq.response.responseTime);
              const data = rq.response.json();
              rq.test('status is 200', () => {
                rq.expect(rq.response.code).to.equal(200);
                rq.expect(rq.response).to.have.status(200);
                rq.expect(rq.response.headers.get('content-type')).to.include('json');
              });
              pm.test('json body', () => {
                pm.expect(data).to.have.property('id', 7);
                pm.expect(data.items).to.be.an('array').and.have.lengthOf(2);
                pm.expect(data.items).to.include(2);
                pm.expect(data.ok).to.be.true;
                pm.expect(pm.response).to.have.header('content-type');
                pm.expect(pm.response).to.have.jsonBody('name', 'Ada');
              });
              rq.test('fails properly', () => {
                rq.expect(data.id).to.equal(8);
              });
              rq.test('async done', (done) => {
                setTimeout(() => { done(); }, 5);
              });
              rq.expect(rq.response).to.have.responseTime.below(100);
              rq.expect(rq.response.headers).to.have.property('content-type');
              pm.expect('abc').to.match(/b/).and.not.equal('def');
              rq.environment.set('fromResponse', data.name);
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.logs[0].message).toBe('status 200 OK 42');
    expect(result.tests).toHaveLength(4);
    expect(result.tests.map((test) => [test.name, test.passed])).toEqual([
      ['status is 200', true],
      ['json body', true],
      ['fails properly', false],
      ['async done', true],
    ]);
    expect(result.tests[2].description).toContain('equal 8');
    expect(result.variables.environment).toEqual([{ kind: 'set', key: 'fromResponse', value: 'Ada' }]);
  });

  it('supports sendRequest, fetch, callbacks, timers and runRequest', async () => {
    const sendRequest = vi.fn(async (request: ScriptSendRequest) => ({
      status: 201,
      headers: [{ name: 'content-type', value: 'application/json' }],
      bodyBase64: utf8ToBase64(JSON.stringify({ echoed: request.url })),
      durationMs: 7,
    }));
    const runRequest = vi.fn(async () => ({
      status: 200,
      headers: [],
      bodyBase64: utf8ToBase64('saved'),
      durationMs: 3,
    }));
    const result = await runApiScripts(
      input({
        scripts: [
          {
            scope: 'request',
            name: 'Run',
            source: `
              const a = await rq.sendRequest('https://other.test/a?x=1');
              console.log('a', a.code, a.json().echoed);
              await new Promise((resolve) => {
                rq.sendRequest({ url: '/relative', method: 'POST', header: { 'X-A': '1' }, body: { mode: 'raw', raw: 'hi' } }, (err, res) => {
                  console.log('cb', err, res.code, res.text());
                  resolve();
                });
              });
              const f = await fetch('https://other.test/fetch');
              console.log('fetch', f.ok, f.status, (await f.json()).echoed);
              const saved = await rq.execution.runRequest('req_other', { variables: { a: 1 } });
              console.log('saved', saved.code, saved.text());
            `,
          },
        ],
        sendRequest,
        runRequest,
      }),
    );
    expect(result.error).toBeNull();
    expect(sendRequest).toHaveBeenCalledTimes(3);
    expect(sendRequest.mock.calls[0][0]).toMatchObject({ method: 'GET', url: 'https://other.test/a?x=1' });
    expect(sendRequest.mock.calls[1][0]).toMatchObject({
      method: 'POST',
      url: 'https://api.test/relative',
      headers: { 'X-A': '1' },
    });
    expect(Buffer.from(String(sendRequest.mock.calls[1][0].bodyBase64), 'base64').toString()).toBe('hi');
    expect(sendRequest.mock.calls[2][0].url).toBe('https://other.test/fetch');
    expect(runRequest).toHaveBeenCalledWith('req_other', { a: 1 });
    expect(result.logs.map((log) => log.message)).toEqual([
      'a 201 https://other.test/a?x=1',
      'cb null 201 {"echoed":"https://api.test/relative"}',
      'fetch true 201 https://other.test/fetch',
      'saved 200 saved',
    ]);
  });

  it('reports script errors and timeouts without throwing from the runner', async () => {
    const failed = await runApiScripts(
      input({ scripts: [{ scope: 'request', name: 'Run', source: 'throw new Error("boom");' }] }),
    );
    expect(failed.error).toContain('boom');
    expect(failed.logs.at(-1)).toMatchObject({ level: 'error', message: expect.stringContaining('boom') });

    const timedOut = await runApiScripts(
      input({
        timeoutMs: 30,
        scripts: [{ scope: 'request', name: 'Run', source: 'await new Promise(() => {});' }],
      }),
    );
    expect(timedOut.error).toMatch(/timed out/i);

    const skipInPost = await runApiScripts(
      input({
        phase: 'post-response',
        response: baseResponse(),
        scripts: [{ scope: 'request', name: 'Run', source: 'rq.execution.skipRequest();' }],
      }),
    );
    expect(skipInPost.error).toMatch(/only be called from a pre-request script/i);
  });

  it('supports legacy postman globals, tests object and skipRequest/nextRequest', async () => {
    const result = await runApiScripts(
      input({
        scripts: [
          {
            scope: 'request',
            name: 'Run',
            source: `
              postman.setEnvironmentVariable('legacy', 'yes');
              tests['legacy test passes'] = true;
              tests['legacy test fails'] = false;
              pm.execution.setNextRequest('Next request');
              console.log(typeof pm.environment.set, rq.$randomInt(1, 1), rq.$timestamp() > 0);
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.variables.environment).toEqual([{ kind: 'set', key: 'legacy', value: 'yes' }]);
    expect(result.tests.map((test) => [test.name, test.passed])).toEqual([
      ['legacy test passes', true],
      ['legacy test fails', false],
    ]);
    expect(result.nextRequest).toEqual({ set: true, value: 'Next request' });
    expect(result.logs[0].message).toMatch(/^function 1 true$/);
  });

  it('applies variable ops and request snapshots for host integration', () => {
    const rows = [
      { id: 'v1', key: 'a', value: '1', enabled: true },
      { id: 'v2', key: 'b', value: '2', enabled: true },
    ];
    expect(
      applyScriptVariableOps(rows, [
        { kind: 'set', key: 'a', value: 'new' },
        { kind: 'set', key: 'c', value: { nested: 1 } },
        { kind: 'unset', key: 'b' },
      ]),
    ).toEqual([
      { id: 'v1', key: 'a', value: 'new', enabled: true },
      { id: expect.stringMatching(/^var_/), key: 'c', value: '{"nested":1}', enabled: true },
    ]);
    expect(applyScriptVariableOps(rows, [{ kind: 'clear' }])).toEqual([]);
    expect(applyScriptRuntimeOps({ a: 1, b: 2 }, [
      { kind: 'set', key: 'c', value: 3 },
      { kind: 'unset', key: 'a' },
    ])).toEqual({ b: 2, c: 3 });
    const original = baseRequest();
    const snapshot = scriptRequestFromDocument(
      {
        method: 'POST',
        url: 'https://api.test/x?a=1',
        headers: [{ name: 'X-Sent', value: '1' }],
        body: { mode: 'raw', text: 'payload', base64: '' },
      },
      original,
    );
    expect(snapshot.method).toBe('POST');
    expect(snapshot.url).toBe('https://api.test/x');
    expect(snapshot.params).toEqual([{ key: 'a', value: '1', enabled: true }]);
    expect(snapshot.headers).toEqual([{ key: 'X-Sent', value: '1', enabled: true }]);
    expect(snapshot.body).toMatchObject({ mode: 'raw', text: 'payload' });
    expect(replaceScriptTemplate('{{a}} {{missing}}', (name: string) => (name === 'a' ? 'A' : undefined))).toBe('A {{missing}}');
  });

  it('supports URL getters/updating, body modes and auth wrapper', async () => {
    const result = await runApiScripts(
      input({
        request: baseRequest({ url: 'https://api.test/v1/users?page=1#top' }),
        scripts: [
          {
            scope: 'request',
            name: 'Run',
            source: `
              const url = rq.request.url;
              console.log(url.protocol, url.getHost(), url.port, url.getPath(), url.getQueryString(), url.hash, url.getRemote(true));
              url.path.push('v2');
              url.query.upsert({ key: 'limit', value: '10' });
              rq.request.url.host = ['api', 'example', 'com'];
              rq.request.url.port = '8443';
              rq.request.body = { mode: 'urlencoded', urlencoded: 'a=1&b=two words' };
              rq.request.body.urlencoded.add({ key: 'c', value: '3' });
              rq.request.body.urlencoded.one('a').value = '9';
              rq.request.headers.upsert({ key: 'X-One', value: '1' });
              rq.request.headers.one('X-One').disabled = true;
              rq.request.headers.add('X-Two: 2');
              const headers = rq.request.getHeaders({ enabled: true });
              console.log(JSON.stringify(headers), JSON.stringify(rq.request.body.toJSON()), rq.request.body.toString());
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.logs[0].message).toBe('https api.test  /v1/users page=1 top api.test:443');
    expect(result.logs[1].message).toContain('{"X-Two":"2"}');
    expect(result.logs[1].message).toContain('"mode":"urlencoded"');
    expect(result.logs[1].message).toContain('a=9&b=two%20words&c=3');
    expect(result.request.url).toContain('https://api.example.com:8443/v1/users/v2');
    expect(result.request.url).toContain('limit=10');
    expect(result.request.body.text).toBe('a=9&b=two%20words&c=3');
    expect(result.request.headers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'Content-Type', value: 'application/x-www-form-urlencoded' }),
        expect.objectContaining({ key: 'X-One', enabled: false }),
        expect.objectContaining({ key: 'X-Two', value: '2' }),
      ]),
    );
  });

  it('persists request, folder and collection scripts and imports Postman/Requestly scripts', () => {
    const collection = parseCollection({
      id: 'col_scripts',
      name: 'With scripts',
      updatedAtUnixMs: 1,
      document: JSON.stringify({
        version: 3,
        id: 'col_scripts',
        name: 'With scripts',
        scripts: { preRequest: 'console.log("collection pre");', postResponse: 'console.log("collection post");' },
        items: [
          {
            type: 'folder',
            id: 'fld_1',
            name: 'Folder',
            scripts: { preRequest: 'console.log("folder pre");' },
            items: [
              {
                type: 'request',
                id: 'req_1',
                name: 'Request',
                url: 'https://api.test/x',
                scripts: { preRequest: 'console.log("request pre");', postResponse: 'console.log("request post");' },
              },
            ],
          },
        ],
      }),
    });
    expect(collection.scripts.preRequest).toContain('collection pre');
    const folder = collection.items[0];
    if (folder.kind !== 'folder') throw new Error('folder expected');
    expect(folder.scripts.preRequest).toContain('folder pre');
    const request = folder.items[0];
    if (request.kind !== 'request') throw new Error('request expected');
    expect(request.scripts.postResponse).toContain('request post');
    const doc = collectionToDocument(collection);
    const saved = JSON.parse(doc.document);
    expect(saved.scripts).toEqual({
      preRequest: 'console.log("collection pre");',
      postResponse: 'console.log("collection post");',
    });
    expect(saved.items[0].scripts).toEqual({
      preRequest: 'console.log("folder pre");',
      postResponse: '',
    });
    expect(saved.items[0].items[0].scripts).toEqual({
      preRequest: 'console.log("request pre");',
      postResponse: 'console.log("request post");',
    });
    const reloaded = parseCollection(doc);
    const reloadedFolder = reloaded.items[0];
    if (reloadedFolder.kind !== 'folder') throw new Error('folder expected');
    const reloadedRequest = reloadedFolder.items[0];
    if (reloadedRequest.kind !== 'request') throw new Error('request expected');
    expect(reloadedRequest.scripts.postResponse).toContain('request post');

    // Postman events at collection, folder and request level.
    const postmanDoc = JSON.stringify({
      info: { name: 'Postman scripts' },
      event: [{ listen: 'prerequest', script: { type: 'text/javascript', exec: ['console.log("c");'] } }],
      item: [
        {
          name: 'Folder',
          event: [{ listen: 'prerequest', script: { type: 'text/javascript', exec: ['console.log("f");'] } }],
          item: [
            {
              name: 'Req',
              request: { method: 'GET', url: 'https://api.test/x' },
              event: [
                { listen: 'prerequest', script: { type: 'text/javascript', exec: ['console.log("r");'] } },
                {
                  listen: 'test',
                  script: {
                    type: 'text/javascript',
                    exec: [
                      'pm.test("ok", () => {',
                      '  const body = pm.response.json();',
                      '  pm.expect(body.id).to.equal(7);',
                      '});',
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    const imported = importPostmanCollection(postmanDoc).collection;
    expect(imported.scripts.preRequest).toBe('console.log("c");');
    const pmFolder = imported.items[0];
    if (pmFolder.kind !== 'folder') throw new Error('folder expected');
    expect(pmFolder.scripts.preRequest).toBe('console.log("f");');
    const pmRequest = pmFolder.items[0];
    if (pmRequest.kind !== 'request') throw new Error('request expected');
    expect(pmRequest.scripts.preRequest).toBe('console.log("r");');
    expect(pmRequest.scripts.postResponse).toContain('pm.test("ok"');
    expect(pmRequest.tests).toHaveLength(0);

    const exported = encodePostmanCollection(imported);
    const reimported = importPostmanCollection(exported).collection;
    expect(reimported.scripts.preRequest).toBe('console.log("c");');
    const reFolder = reimported.items[0];
    if (reFolder.kind !== 'folder') throw new Error('folder expected');
    const reRequest = reFolder.items[0];
    if (reRequest.kind !== 'request') throw new Error('request expected');
    expect(reRequest.scripts.postResponse).toContain('pm.test("ok"');
    expect(reRequest.scripts.preRequest).toBe('console.log("r");');

    // Requestly collection/folder/request scripts.
    const requestly = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [
          { id: 'c1', type: 'collection', name: 'R scripts', data: { scripts: { preRequest: 'c-pre', postResponse: 'c-post' } } },
          { id: 'f1', type: 'collection', parentId: 'c1', name: 'Folder', data: { scripts: { preRequest: 'f-pre' } } },
          {
            id: 'r1',
            type: 'api',
            parentId: 'f1',
            name: 'Req',
            data: {
              type: 'http',
              request: { url: 'https://api.test/x', method: 'GET' },
              scripts: { preRequest: 'r-pre', postResponse: 'r-post' },
            },
          },
        ],
      }),
    );
    const rCollection = requestly.collections[0];
    expect(rCollection.scripts).toEqual({ preRequest: 'c-pre', postResponse: 'c-post' });
    const rFolder = rCollection.items[0];
    if (rFolder.kind !== 'folder') throw new Error('folder expected');
    expect(rFolder.scripts.preRequest).toBe('f-pre');
    const rRequest = rFolder.items[0];
    if (rRequest.kind !== 'request') throw new Error('request expected');
    expect(rRequest.scripts).toEqual({ preRequest: 'r-pre', postResponse: 'r-post' });
    expect(requestly.warnings.some((warning) => /scripts were not imported/i.test(warning))).toBe(false);
  });

  it('records rq/pm.visualizer template and data and supports clear', async () => {
    const result = await runApiScripts(
      input({
        phase: 'post-response',
        response: baseResponse(),
        scripts: [
          {
            scope: 'request',
            name: 'Visual',
            source: `
              rq.visualizer.set('<h2>{{name}}</h2>', { name: rq.response.json().name, count: 2 });
              console.log('has visualizer', rq.visualizer.get().data.name);
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.visualizer).toMatchObject({
      template: '<h2>{{name}}</h2>',
      data: { name: 'Ada', count: 2 },
      phase: 'post-response',
      scope: 'request',
      scopeName: 'Visual',
    });
    expect(result.logs[0].message).toBe('has visualizer Ada');

    const cleared = await runApiScripts(
      input({
        scripts: [
          {
            scope: 'request',
            name: 'Visual',
            source: `
              pm.visualizer.set('template', { ok: true });
              pm.visualizer.clear();
              console.log('cleared', rq.visualizer.get());
            `,
          },
        ],
      }),
    );
    expect(cleared.error).toBeNull();
    expect(cleared.visualizer).toBeNull();
    expect(cleared.logs[0].message).toBe('cleared undefined');

    const sanitized = await runApiScripts(
      input({
        scripts: [
          {
            scope: 'request',
            name: 'Visual',
            source: `rq.visualizer.set('t', { fn: () => 1, missing: undefined });`,
          },
        ],
      }),
    );
    expect(sanitized.error).toBeNull();
    expect(sanitized.visualizer?.data).toEqual({});
  });

  it('renders visualizer templates with options helpers, partials and inline partials', async () => {
    const result = await runApiScripts(
      input({
        phase: 'post-response',
        response: baseResponse(),
        scripts: [
          {
            scope: 'request',
            name: 'Visual helpers',
            source: `
              rq.visualizer.set(
                '{{#each items as |item i|}}{{i}}:{{upper item.name}}{{#if (gt item.n 1)}}!{{/if}};{{/each}} {{> foot}} {{#*inline "badge"}}[{{label}}]{{/inline}}{{> badge}}',
                { items: [{ name: 'a', n: 1 }, { name: 'b', n: 2 }], label: 'OK' },
                {
                  helpers: { upper: (value) => String(value).toUpperCase() },
                  partials: { foot: '[{{#if (and true (not missing))}}ok{{/if}}]' },
                },
              );
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.visualizer).toMatchObject({
      helperNames: ['upper'],
      partials: { foot: '[{{#if (and true (not missing))}}ok{{/if}}]' },
      renderedHtml: '0:A;1:B!; [ok] [OK]',
      renderError: null,
    });
  });

  it('renders visualizer templates with registered helpers and partials', async () => {
    const result = await runApiScripts(
      input({
        phase: 'post-response',
        response: baseResponse(),
        scripts: [
          {
            scope: 'request',
            name: 'Visual registered',
            source: `
              pm.visualizer.registerHelper('wrap', (value) => '<' + value + '>');
              pm.visualizer.registerPartial('inlineBadge', '{{#with label}}{{wrap this}}{{/with}}');
              rq.visualizer.set('{{> inlineBadge}} {{> (lookup . "partialName")}}', { label: 'x', partialName: 'extra' }, {
                partials: { extra: '{{#*inline "local"}}L{{/inline}}{{> local}}' },
              });
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.visualizer).toMatchObject({
      template: '{{> inlineBadge}} {{> (lookup . "partialName")}}',
      helperNames: ['wrap'],
      partials: {
        inlineBadge: '{{#with label}}{{wrap this}}{{/with}}',
        extra: '{{#*inline "local"}}L{{/inline}}{{> local}}',
      },
      renderedHtml: '&lt;x&gt; L',
      renderError: null,
    });
  });

  it('renders built-in visualizer helpers and exposes registered helpers in rendered output', async () => {
    const result = await runApiScripts(
      input({
        phase: 'post-response',
        response: baseResponse(),
        scripts: [
          {
            scope: 'request',
            name: 'Visual builtins',
            source: `
              rq.visualizer.set(
                '{{#if (and ok (not missing))}}Y{{else}}N{{/if}}/{{#unless (eq n 0)}}NZ{{/unless}}/{{#with (lookup user "profile")}}{{name}}{{/with}}/{{#*inline "row"}}[{{@index}}:{{this}}]{{/inline}}{{#each list}}{{> row}}{{/each}}',
                { ok: true, n: 2, user: { profile: { name: 'Ada' } }, list: ['a', 'b'] },
              );
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.visualizer?.renderError).toBeNull();
    expect(result.visualizer?.renderedHtml).toBe('Y/NZ/Ada/[0:a][1:b]');
  });

  it('merges nested runRequest logs, tests and visualizer summaries in order', async () => {
    const nestedVisualizer = {
      template: '<p>{{name}}</p>',
      data: { name: 'B' },
      phase: 'post-response' as const,
      scope: 'request' as const,
      scopeName: 'B',
      renderedHtml: '<p>B</p>',
      renderError: null,
    };
    const runRequest = vi.fn(async () => ({
      status: 200,
      headers: [],
      bodyBase64: utf8ToBase64('ok'),
      durationMs: 3,
      nested: {
        requestId: 'req_b',
        requestName: 'B',
        depth: 1,
        logs: [
          {
            level: 'log' as const,
            phase: 'pre-request' as const,
            scope: 'request' as const,
            scopeName: 'B',
            requestId: 'req_b',
            requestName: 'B',
            depth: 1,
            message: 'nested pre',
          },
          {
            level: 'warn' as const,
            phase: 'post-response' as const,
            scope: 'request' as const,
            scopeName: 'B',
            requestId: 'req_b',
            requestName: 'B',
            depth: 1,
            message: 'nested post',
          },
        ],
        tests: [
          {
            assertionId: 'script:post-response:0:0',
            name: 'nested test',
            passed: true,
            expected: '',
            actual: '',
            description: 'nested test',
            failed: false,
            requestId: 'req_b',
            requestName: 'B',
            depth: 1,
          },
        ],
        visualizer: nestedVisualizer,
        nestedRuns: [
          { requestId: 'req_c', requestName: 'C', depth: 2, visualizer: null },
        ],
      },
    }));
    const result = await runApiScripts(
      input({
        runRequest,
        scripts: [
          {
            scope: 'request',
            name: 'Outer',
            source: `
              console.log('before');
              rq.test('outer before', () => {
                rq.expect(1).to.equal(1);
              });
              const res = await rq.execution.runRequest('req_b');
              console.log('after', res.code);
              rq.test('outer after', () => {
                rq.expect(2).to.equal(2);
              });
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.logs.map((entry) => entry.message)).toEqual([
      'before',
      'nested pre',
      'nested post',
      'after 200',
    ]);
    expect(result.logs.map((entry) => entry.depth)).toEqual([0, 1, 1, 0]);
    expect(result.logs.map((entry) => entry.requestName)).toEqual([
      'Run',
      'B',
      'B',
      'Run',
    ]);
    expect(result.tests.map((test) => [test.name, test.depth, test.requestName])).toEqual([
      ['outer before', 0, 'Run'],
      ['nested test', 1, 'B'],
      ['outer after', 0, 'Run'],
    ]);
    expect(result.nestedRuns).toEqual([
      { requestId: 'req_c', requestName: 'C', depth: 2, visualizer: null },
      { requestId: 'req_b', requestName: 'B', depth: 1, visualizer: nestedVisualizer },
    ]);
  });

  it('caps merged nested log and test entries', async () => {
    const nestedLogs = Array.from({ length: 300 }, (_, index) => ({
      level: 'log' as const,
      phase: 'pre-request' as const,
      scope: 'request' as const,
      scopeName: 'B',
      requestId: 'req_b',
      requestName: 'B',
      depth: 1,
      message: `nested ${index}`,
    }));
    const nestedTests = Array.from({ length: 300 }, (_, index) => ({
      assertionId: `nested:${index}`,
      name: `test ${index}`,
      passed: true,
      expected: '',
      actual: '',
      description: '',
      failed: false,
      requestId: 'req_b',
      requestName: 'B',
      depth: 1,
    }));
    const result = await runApiScripts(
      input({
        runRequest: vi.fn(async () => ({
          status: 200,
          headers: [],
          bodyBase64: '',
          durationMs: 1,
          nested: {
            requestId: 'req_b',
            requestName: 'B',
            depth: 1,
            logs: nestedLogs,
            tests: nestedTests,
            visualizer: null,
          },
        })),
        scripts: [
          {
            scope: 'request',
            name: 'Outer',
            source: `
              console.log('outer start');
              await rq.execution.runRequest('req_b');
              console.log('outer end');
            `,
          },
        ],
      }),
    );
    expect(result.error).toBeNull();
    expect(result.logs.length).toBeLessThanOrEqual(250);
    expect(result.logs[0].message).toBe('outer start');
    expect(result.tests.length).toBeLessThanOrEqual(250);
  });

  it('cancels an in-process script and clears timers when the signal aborts', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const promise = runApiScripts(
      input({
        signal: controller.signal,
        timeoutMs: 5_000,
        scripts: [
          {
            scope: 'request',
            name: 'Cancel me',
            source: `
              console.log('started');
              const result = await rq.sendRequest('https://api.test/slow');
              console.log('unreachable', result.code);
            `,
          },
        ],
        sendRequest: vi.fn((): Promise<never> => new Promise(() => undefined)),
      }),
    );
    setTimeout(() => controller.abort(), 30);
    const result = await promise;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.error).toBe('Script was cancelled.');
    expect(result.logs.map((entry) => entry.message)).toEqual([
      'started',
      'Script was cancelled.',
    ]);
  });

  it('guards imported collection scripts until trusted and limits runRequest chains', () => {
    const collection = parseCollection({
      id: 'col_trust',
      name: 'Trusted?',
      updatedAtUnixMs: 1,
      document: JSON.stringify({
        version: 3,
        id: 'col_trust',
        name: 'Trusted?',
        items: [
          {
            type: 'request',
            id: 'req_a',
            name: 'A',
            url: 'https://api.test/a',
            scripts: { preRequest: 'console.log("a");' },
          },
          {
            type: 'request',
            id: 'req_b',
            name: 'B',
            url: 'https://api.test/b',
          },
          {
            type: 'request',
            id: 'req_c',
            name: 'C',
            url: 'https://api.test/c',
          },
        ],
      }),
    });
    expect(collectionHasScripts(collection)).toBe(true);
    {
      const empty = parseCollection({
        id: 'col_empty',
        name: 'Empty',
        updatedAtUnixMs: 1,
        document: JSON.stringify({ version: 3, id: 'col_empty', name: 'Empty', items: [] }),
      });
      expect(collectionHasScripts(empty)).toBe(false);
    }
    expect(collectionScriptsUntrusted(collection)).toBe(false);
    const untrusted = withCollectionScriptsTrust(collection, false);
    expect(untrusted.raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY]).toBe(true);
    expect(collectionScriptsUntrusted(untrusted)).toBe(true);
    expect(collection.raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY]).toBeUndefined();
    expect(collectionScriptGuardMessage(untrusted)).toContain('Enable scripts');
    const persisted = parseCollection(collectionToDocument(untrusted));
    expect(collectionScriptsUntrusted(persisted)).toBe(true);
    const trusted = withCollectionScriptsTrust(untrusted, true);
    expect(collectionScriptsUntrusted(trusted)).toBe(false);
    expect(trusted.raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY]).toBeUndefined();

    const initial = initialScriptRunRequestChain('req_a');
    expect(initial).toEqual({ depth: 0, requestIds: ['req_a'] });
    const next = nextScriptRunRequestTarget(collection, 'req_b', initial);
    expect(next.request.id).toBe('req_b');
    expect(next.chain).toEqual({ depth: 1, requestIds: ['req_a', 'req_b'] });
    expect(() => nextScriptRunRequestTarget(collection, 'req_a', next.chain)).toThrow(/recursively/i);
    expect(() => nextScriptRunRequestTarget(collection, 'req_b', next.chain)).toThrow(/recursively/i);
    expect(() => nextScriptRunRequestTarget(collection, 'missing', initial)).toThrow(/not found/i);
    expect(() => nextScriptRunRequestTarget(collection, '   ', initial)).toThrow(/requires/i);
    const deepest = {
      depth: SCRIPT_RUN_REQUEST_MAX_DEPTH,
      requestIds: ['req_a', 'req_b'],
    };
    expect(() => nextScriptRunRequestTarget(collection, 'req_c', deepest)).toThrow(/at most 3/i);
  });

});
