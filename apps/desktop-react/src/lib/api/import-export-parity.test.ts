import { describe, expect, it } from 'vitest';
import { parseCollection, type RequestModel } from '../api-model';
import {
  evaluateApiAssertions,
  evaluateApiExtractions,
} from './assertions';
import { importBrunoRequest } from './importers/bruno';
import {
  encodePostmanCollection,
  exportPostmanCollection,
  importPostmanCollection,
} from './importers/postman';
import { importRequestly } from './importers/requestly';
import { runApiScripts } from './scripts';
import { utf8ToBase64 } from './encoding';

function requestFrom(
  collection: ReturnType<typeof parseCollection>,
  name: string,
): RequestModel {
  const find = (items: ReturnType<typeof parseCollection>['items']): RequestModel | null => {
    for (const item of items) {
      if (item.kind === 'folder') {
        const nested = find(item.items);
        if (nested) return nested;
      } else if (item.name === name) {
        return item;
      }
    }
    return null;
  };
  const request = find(collection.items);
  if (!request) throw new Error(`Missing request ${name}`);
  return request;
}

describe('Requestly environment import parity', () => {
  it('imports environments, sync/local values, enablement and secrets', () => {
    const result = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [
          { id: 'col_1', type: 'collection', name: 'Users' },
          {
            id: 'req_1',
            type: 'api',
            parentId: 'col_1',
            name: 'List users',
            data: { type: 'http', request: { method: 'GET', url: '{{base}}/users' } },
          },
          {
            id: 'env_record',
            type: 'environment',
            name: 'Record environment',
            data: { variables: { region: { syncValue: 'eu', isEnabled: true } } },
          },
        ],
        environments: [
          {
            id: 'env_staging',
            name: 'Staging',
            variables: {
              base: {
                id: 'var_base',
                syncValue: 'https://sync.test',
                localValue: 'https://local.test',
                isEnabled: true,
                type: 'string',
              },
              initialOnly: {
                syncValue: 'https://initial.test',
                localValue: '',
                isEnabled: true,
              },
              disabled: { localValue: 'off', isEnabled: false },
              token: { syncValue: 'shh', isEnabled: true, type: 'secret' },
              apiKey: { syncValue: 'key-value', secret: true },
              flag: { syncValue: true, isEnabled: true, type: 'boolean' },
            },
          },
          {
            name: 'Array variables',
            variables: [
              { key: 'host', value: 'api.test', enabled: true },
              { key: 'password', syncValue: 'pw', isEnabled: true, type: 'secret' },
              { key: 'off', localValue: 'x', disabled: true },
            ],
          },
        ],
        packages: [
          { id: 'pkg_1', name: 'moment', content: 'module.exports = {};' },
        ],
      }),
    );

    expect(result.requestCount).toBe(1);
    expect(result.collections[0].variables).toEqual([]);
    expect(result.environments).toHaveLength(3);
    const staging = result.environments.find((environment) => environment.name === 'Staging');
    if (!staging) throw new Error('missing staging environment');
    expect(staging.id).toBe('env_staging');
    const stagingVars = Object.fromEntries(
      staging.variables.map((variable) => [variable.key, variable]),
    );
    expect(stagingVars['base']).toMatchObject({
      id: 'var_base',
      value: 'https://local.test',
      enabled: true,
      secret: false,
    });
    expect(stagingVars['initialOnly']).toMatchObject({
      value: 'https://initial.test',
      enabled: true,
    });
    expect(stagingVars['disabled']).toMatchObject({ value: 'off', enabled: false });
    expect(stagingVars['token']).toMatchObject({ value: 'shh', secret: true });
    expect(stagingVars['apiKey']).toMatchObject({ value: 'key-value', secret: true });
    expect(stagingVars['flag']).toMatchObject({ value: 'true', secret: false });

    const arrayEnvironment = result.environments.find(
      (environment) => environment.name === 'Array variables',
    );
    if (!arrayEnvironment) throw new Error('missing array environment');
    const arrayVars = Object.fromEntries(
      arrayEnvironment.variables.map((variable) => [variable.key, variable]),
    );
    expect(arrayVars['host']).toMatchObject({ value: 'api.test', enabled: true });
    expect(arrayVars['password']).toMatchObject({ value: 'pw', secret: true });
    expect(arrayVars['off']).toMatchObject({ value: 'x', enabled: false });

    const recordEnvironment = result.environments.find(
      (environment) => environment.name === 'Record environment',
    );
    if (!recordEnvironment) throw new Error('missing record environment');
    expect(recordEnvironment.variables[0]).toMatchObject({
      key: 'region',
      value: 'eu',
      enabled: true,
    });

    expect(
      result.warnings.some((warning) => /environments were not imported/i.test(warning)),
    ).toBe(false);
    expect(
      result.warnings.some((warning) => warning.includes('malformed')),
    ).toBe(false);
    expect(
      result.warnings.some((warning) =>
        warning.includes(
          'Requestly custom package \"moment\" was not required by any imported script',
        ),
      ),
    ).toBe(true);
  });

  it('allows an environments-only Requestly export and map-keyed environments', () => {
    const result = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [],
        environments: [
          { id: 'env_only', name: 'Only env', variables: { base: { syncValue: 'https://api.test' } } },
        ],
      }),
    );
    expect(result.collections).toEqual([]);
    expect(result.environments).toHaveLength(1);
    expect(result.environments[0]).toMatchObject({
      id: 'env_only',
      name: 'Only env',
      variables: [expect.objectContaining({ key: 'base', value: 'https://api.test' })],
    });

    const mapForm = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [],
        environments: {
          env_map: { name: 'Mapped env', variables: { base: { localValue: 'https://map.test' } } },
        },
      }),
    );
    expect(mapForm.environments[0]).toMatchObject({
      id: 'env_map',
      name: 'Mapped env',
      variables: [expect.objectContaining({ key: 'base', value: 'https://map.test' })],
    });
  });
});

describe('Requestly custom package import', () => {
  it('inlines custom package modules into collection, folder and request scripts', async () => {
    const result = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [
          {
            id: 'col_pkg',
            type: 'collection',
            name: 'Packages',
            data: {
              scripts: {
                preRequest: 'const shared = require("shared.js"); console.log(shared.label);',
              },
            },
          },
          {
            id: 'folder_pkg',
            type: 'collection',
            parentId: 'col_pkg',
            name: 'Nested',
            data: {},
          },
          {
            id: 'req_pkg',
            type: 'api',
            parentId: 'folder_pkg',
            name: 'Signed',
            data: {
              type: 'http',
              request: { method: 'GET', url: 'https://api.test/data' },
              scripts: {
                preRequest:
                  'const helpers = require("signing-helpers.js");\nrq.collectionVariables.set("signed", helpers.sign("payload"));',
                postResponse: 'const shared = require("shared"); console.log(shared.label);',
              },
            },
          },
        ],
        packages: [
          {
            id: 'pkg_signing',
            name: 'signing-helpers',
            content:
              'const shared = require("shared.js");\nmodule.exports = { sign: (text) => shared.label + ":" + text };',
          },
          {
            name: 'shared',
            content: 'module.exports = { label: "signed" };',
          },
        ],
      }),
    );

    expect(result.warnings).toEqual([]);
    expect(result.requestCount).toBe(1);
    const collection = result.collections[0];
    expect(collection.scripts.preRequest).toContain('/* htk:requestly-packages */');
    expect(collection.scripts.preRequest).toContain('__htkRequestlyRequire("shared")');
    expect(collection.scripts.preRequest).not.toContain('require("shared.js")');
    expect(collection.raw._requestly_packages).toEqual([
      {
        id: 'pkg_signing',
        name: 'signing-helpers',
        content:
          'const shared = require("shared.js");\nmodule.exports = { sign: (text) => shared.label + ":" + text };',
      },
      { name: 'shared', content: 'module.exports = { label: "signed" };' },
    ]);
    const folder = collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    const request = folder.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.scripts.preRequest).toContain('__htkRequestlyRequire("signing-helpers")');
    expect(request.scripts.preRequest).not.toContain('require("signing-helpers.js")');
    expect(request.scripts.preRequest).toContain('module.exports = { sign: (text)');
    expect(request.scripts.preRequest).toContain('module.exports = { label: "signed" };');
    expect(request.scripts.postResponse).toContain('__htkRequestlyRequire("shared")');

    const run = await runApiScripts({
      phase: 'pre-request',
      scripts: [{ scope: 'request', name: request.name, source: request.scripts.preRequest }],
      request,
      variables: {
        environment: { id: 'env_pkg', name: 'Env', values: {} },
        collection: {},
        globals: {},
        request: {},
        runtime: {},
        iteration: {},
      },
      info: {
        requestId: request.id,
        requestName: request.name,
        iteration: 1,
        iterationCount: 1,
        location: ['Packages', 'Nested', 'Signed'],
      },
      sendRequest: async () => {
        throw new Error('unexpected sendRequest');
      },
    });
    expect(run.error).toBeNull();
    expect(run.variables.collection).toContainEqual({
      kind: 'set',
      key: 'signed',
      value: 'signed:payload',
    });
  });

  it('accepts package maps and file wrappers and warns accurately for unusable or unused packages', () => {
    const result = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [
          { id: 'c1', type: 'collection', name: 'Mapped packages' },
          {
            id: 'r1',
            type: 'api',
            parentId: 'c1',
            name: 'Both',
            data: {
              type: 'http',
              request: { method: 'GET', url: 'https://api.test/both' },
              scripts: {
                preRequest:
                  'const alpha = require("alpha.js"); const beta = require("beta"); console.log(alpha.value + beta.value);',
              },
            },
          },
        ],
        packages: {
          alpha: 'module.exports = { value: 1 };',
          beta: {
            name: 'beta',
            files: [
              { path: 'README.md', content: 'documentation' },
              { path: 'beta.js', content: 'module.exports = { value: 2 };' },
            ],
          },
          gamma: { name: 'gamma', content: 'module.exports = { value: 3 };' },
          broken: { name: 'broken' },
        },
      }),
    );

    expect(
      result.warnings.some(
        (warning) =>
          warning.includes('Requestly custom package "broken"') &&
          warning.includes('no JavaScript module source'),
      ),
    ).toBe(true);
    expect(
      result.warnings.some(
        (warning) =>
          warning.includes('Requestly custom package "gamma"') &&
          warning.includes('not required by any imported script'),
      ),
    ).toBe(true);
    expect(
      result.warnings.some(
        (warning) =>
          warning.includes('custom package "alpha"') ||
          warning.includes('custom package "beta"'),
      ),
    ).toBe(false);

    const collection = result.collections[0];
    const request = collection.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.scripts.preRequest).toContain('__htkRequestlyRequire("alpha")');
    expect(request.scripts.preRequest).toContain('__htkRequestlyRequire("beta")');
    expect(request.scripts.preRequest).toContain('module.exports = { value: 1 };');
    expect(request.scripts.preRequest).toContain('module.exports = { value: 2 };');
    expect(request.scripts.preRequest).not.toContain('documentation');
    expect(collection.raw._requestly_packages).toHaveLength(3);
  });

  it('recognizes shimmed dependencies and warns accurately about blocked or unavailable requires', async () => {
    const result = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [
          { id: 'c1', type: 'collection', name: 'External package deps' },
          {
            id: 'r1',
            type: 'api',
            parentId: 'c1',
            name: 'Uses crypto',
            data: {
              type: 'http',
              request: { method: 'GET', url: 'https://api.test/crypto' },
              scripts: {
                preRequest:
                  'const helper = require("crypto-helper.js"); console.log(helper.sign("payload"));',
              },
            },
          },
        ],
        packages: [
          {
            name: 'crypto-helper',
            content:
              'const crypto = require("crypto"); const fs = require("fs"); const leftPad = require("left-pad"); module.exports = { sign: (text) => crypto.createHash("sha256").update(text).digest("hex"), fs, leftPad };',
          },
        ],
      }),
    );

    const warnings = result.warnings.join('\n');
    expect(warnings).not.toContain('requires "crypto"');
    expect(warnings).toContain('Requestly custom package "crypto-helper" requires "fs"');
    expect(warnings).toContain('blocked in HTK API scripts');
    expect(warnings).toContain('Requestly custom package "crypto-helper" requires "left-pad"');
    expect(warnings).toContain('not available in HTK API scripts');
    const request = result.collections[0].items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.scripts.preRequest).toContain('module.exports = {');
    expect(request.scripts.preRequest).toContain('module.exports = { sign:');

    const run = await runApiScripts({
      phase: 'pre-request',
      scripts: [{ scope: 'request', name: request.name, source: request.scripts.preRequest }],
      request,
      variables: {
        environment: { id: 'env_pkg', name: 'Env', values: {} },
        collection: {},
        globals: {},
        request: {},
        runtime: {},
        iteration: {},
      },
      info: {
        requestId: request.id,
        requestName: request.name,
        iteration: 1,
        iterationCount: 1,
        location: ['External package deps', request.name],
      },
      sendRequest: async () => {
        throw new Error('unexpected sendRequest');
      },
    });
    expect(run.error).toContain('"fs"');
    expect(run.error).toContain('blocked');
  });

  it('preserves a packages-only export in collection metadata instead of discarding it', () => {
    const result = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [],
        packages: [{ name: 'standalone', content: 'module.exports = { ok: true };' }],
      }),
    );
    expect(result.collections).toHaveLength(1);
    expect(result.collections[0].name).toBe('Imported Requestly packages');
    expect(result.collections[0].raw._requestly_packages).toEqual([
      { name: 'standalone', content: 'module.exports = { ok: true };' },
    ]);
    expect(
      result.warnings.some((warning) =>
        warning.includes('Requestly custom package "standalone" was not required'),
      ),
    ).toBe(true);
  });
});

describe('Bruno script import parity', () => {
  it('imports .bru pre-request and post-response scripts with exact content', () => {
    const bru = `meta {
  name: Scripted
}

get {
  url: https://api.test/items
}

script:pre-request {
  const pre = 1;
  if (pre) {
    console.log("pre", pre);
  }
}

script:post-response {
  console.log("post");
  pm.test("ok", function () {
    pm.response.to.have.status(200);
  });
}
`;
    const result = importBrunoRequest(bru);
    const request = result.collection.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.scripts.preRequest).toBe(
      'const pre = 1;\nif (pre) {\n  console.log("pre", pre);\n}',
    );
    expect(request.scripts.postResponse).toBe(
      'console.log("post");\npm.test("ok", function () {\n  pm.response.to.have.status(200);\n});',
    );
    expect(
      result.warnings.some((warning) => warning.includes('script:')),
    ).toBe(false);
  });

  it('imports OpenCollection YAML runtime scripts in array and map forms', () => {
    const yaml = `info:
  name: YAML scripts
  type: http
http:
  method: POST
  url: https://api.test/items
runtime:
  scripts:
    - type: before-request
      code: |-
        const token = "pre";
        console.log(token);
    - type: after-response
      code: |-
        if (res.ok) {
          bru.setVar("done", true);
        }
`;
    const result = importBrunoRequest(yaml);
    const request = result.collection.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.scripts.preRequest).toBe(
      'const token = "pre";\nconsole.log(token);',
    );
    expect(request.scripts.postResponse).toBe(
      'if (res.ok) {\n  bru.setVar("done", true);\n}',
    );

    const mapForm = `info:
  name: YAML map scripts
  type: http
http:
  method: GET
  url: https://api.test/map
runtime:
  scripts:
    pre-request: |-
      console.log("map pre");
    post-response: |-
      console.log("map post");
`;
    const mapResult = importBrunoRequest(mapForm);
    const mapRequest = mapResult.collection.items[0];
    if (mapRequest.kind !== 'request') throw new Error('expected request');
    expect(mapRequest.scripts.preRequest).toBe('console.log("map pre");');
    expect(mapRequest.scripts.postResponse).toBe('console.log("map post");');
  });
});

describe('Postman assert/extract export parity', () => {
  const sampleBody = {
    id: 7,
    ok: true,
    data: {
      id: 7,
      name: 'Ada',
      token: 'abc',
      items: [{ id: 1 }],
    },
  };

  function buildCollection(withDisabled = false) {
    return parseCollection({
      id: 'col_parity',
      name: 'Postman parity',
      updatedAtUnixMs: 1,
      document: JSON.stringify({
        version: 3,
        id: 'col_parity',
        name: 'Postman parity',
        items: [
          {
            type: 'request',
            id: 'req_parity',
            name: 'Check',
            method: 'GET',
            url: 'https://api.test/items',
            scripts: { preRequest: 'console.log("pre");' },
            tests: [
              { id: 'a1', name: 'Status OK', type: 'status', operator: 'equals', expected: '200', enabled: true },
              { id: 'a2', name: 'Status class', type: 'status', operator: 'inRange', target: '2xx', expected: '', enabled: true },
              { id: 'a3', name: 'Status range', type: 'status', operator: 'inRange', target: '200-299', expected: '', enabled: true },
              { id: 'a4', name: 'Status list', type: 'status', operator: 'oneOf', expected: '200, 201', enabled: true },
              { id: 'a5', name: 'Fast', type: 'duration', operator: 'lessThan', expected: '500', enabled: true },
              { id: 'a6', name: 'At most', type: 'duration', operator: 'atMost', expected: '1000', enabled: true },
              { id: 'a7', name: 'Header exists', type: 'header', operator: 'exists', target: 'X-Id', expected: '', enabled: true },
              { id: 'a8', name: 'Header equals', type: 'header', operator: 'equals', target: 'Content-Type', expected: 'application/json', enabled: true },
              { id: 'a9', name: 'Header contains', type: 'header', operator: 'contains', target: 'X-Mode', expected: 'demo', enabled: true },
              { id: 'a10', name: 'Body contains', type: 'body', operator: 'contains', expected: '"id":7', enabled: true },
              { id: 'a11', name: 'Body JSON', type: 'body', operator: 'equalsJson', expected: JSON.stringify(sampleBody), enabled: true },
              { id: 'a12', name: 'Path exists', type: 'body', operator: 'jsonPathExists', target: 'data.items[0]', expected: '', enabled: true },
              { id: 'a13', name: 'Path equals', type: 'body', operator: 'jsonPathEquals', target: 'data.id', expected: '7', enabled: true },
              { id: 'a14', name: 'Path contains', type: 'body', operator: 'jsonPathContains', target: 'data.name', expected: '"Ada"', enabled: true },
              { id: 'a15', name: 'Content type', type: 'contentType', operator: 'contains', expected: 'application/json', enabled: true },
              ...(withDisabled
                ? [
                    { id: 'a16', name: 'Disabled', type: 'status', operator: 'equals', expected: '500', enabled: false },
                    {
                      id: 'a17',
                      name: 'Disabled "path"\nsecond line',
                      type: 'body',
                      target: 'data.missing',
                      operator: 'jsonPathEquals',
                      expected: '"x"',
                      enabled: false,
                    },
                  ]
                : []),
            ],
            extract: [
              { id: 'e1', name: 'token', source: 'json', path: 'data.token' },
              { id: 'e2', name: 'etag', source: 'header', path: 'etag' },
              { id: 'e3', name: 'statusCode', source: 'status', path: '' },
            ],
          },
        ],
      }),
    });
  }

  it('exports declarative assertions and Extract rules as Postman test code and re-imports them', () => {
    const collection = buildCollection();
    const warnings: string[] = [];
    const document = exportPostmanCollection(collection, warnings) as Record<string, any>;
    expect(warnings).toEqual([]);
    const item = (document['item'] as Record<string, any>[])[0];
    const events = item['event'] as Record<string, any>[];
    const testEvent = events.find((event) => event['listen'] === 'test');
    if (!testEvent) throw new Error('missing test event');
    const source = (testEvent['script']['exec'] as string[]).join('\n');
    expect(source).toContain('pm.test("Status OK", function () {');
    expect(source).toContain('pm.response.to.have.status(200);');
    expect(source).toContain('pm.expect(pm.response.code).to.be.oneOf([200, 201]);');
    expect(source).toContain('pm.expect(pm.response.json()).to.eql(');
    expect(source).toContain(
      'pm.expect(pm.response.headers.get("Content-Type") ?? "").to.include("application/json");',
    );
    expect(source).toContain(
      'pm.collectionVariables.set("token", pm.response.json().data.token);',
    );
    expect(source).toContain(
      'pm.collectionVariables.set("etag", pm.response.headers.get("etag"));',
    );
    expect(source).toContain(
      'pm.collectionVariables.set("statusCode", String(pm.response.code));',
    );

    const imported = importPostmanCollection(encodePostmanCollection(collection));
    const request = requestFrom(imported.collection, 'Check');
    expect(request.scripts.preRequest).toBe('console.log("pre");');
    expect(request.scripts.postResponse).toBe('');
    expect(request.tests.map((test) => ({
      type: test.type,
      target: test.target,
      operator: test.operator,
      expected: test.expected,
      enabled: test.enabled,
    }))).toEqual([
      { type: 'status', target: '', operator: 'equals', expected: '200', enabled: true },
      { type: 'status', target: '2xx', operator: 'inRange', expected: '', enabled: true },
      { type: 'status', target: '200-299', operator: 'inRange', expected: '', enabled: true },
      { type: 'status', target: '', operator: 'oneOf', expected: '200, 201', enabled: true },
      { type: 'duration', target: '', operator: 'lessThan', expected: '500', enabled: true },
      { type: 'duration', target: '', operator: 'atMost', expected: '1000', enabled: true },
      { type: 'header', target: 'X-Id', operator: 'exists', expected: '', enabled: true },
      { type: 'header', target: 'Content-Type', operator: 'equals', expected: 'application/json', enabled: true },
      { type: 'header', target: 'X-Mode', operator: 'contains', expected: 'demo', enabled: true },
      { type: 'body', target: '', operator: 'contains', expected: '"id":7', enabled: true },
      { type: 'body', target: '', operator: 'equalsJson', expected: JSON.stringify(sampleBody), enabled: true },
      { type: 'body', target: 'data.items[0]', operator: 'jsonPathExists', expected: '', enabled: true },
      { type: 'body', target: 'data.id', operator: 'jsonPathEquals', expected: '7', enabled: true },
      { type: 'body', target: 'data.name', operator: 'jsonPathContains', expected: '"Ada"', enabled: true },
      { type: 'contentType', target: '', operator: 'contains', expected: 'application/json', enabled: true },
    ]);
    expect(request.extract.map((extraction) => ({
      name: extraction.name,
      source: extraction.source,
      path: extraction.path,
    }))).toEqual([
      { name: 'token', source: 'json', path: 'data.token' },
      { name: 'etag', source: 'header', path: 'etag' },
      { name: 'statusCode', source: 'status', path: '' },
    ]);

    const body = JSON.stringify(sampleBody);
    const headers = [
      { key: 'Content-Type', value: 'application/json' },
      { key: 'X-Id', value: '7' },
      { key: 'X-Mode', value: 'demo mode' },
      { key: 'etag', value: 'w/123' },
    ];
    const results = evaluateApiAssertions(request.tests, {
      status: 200,
      durationMs: 100,
      headers,
      body,
      contentType: 'application/json',
    });
    expect(results).toHaveLength(15);
    expect(results.filter((result) => !result.passed)).toEqual([]);
    const extracted = evaluateApiExtractions(request.extract, {
      status: 200,
      headers,
      body,
      contentType: 'application/json',
    });
    expect(extracted.map((result) => [result.name, result.found, result.value])).toEqual([
      ['token', true, 'abc'],
      ['etag', true, 'w/123'],
      ['statusCode', true, '200'],
    ]);
  });

  it('round-trips disabled assertions without executing them in Postman', () => {
    const collection = buildCollection(true);
    const original = requestFrom(collection, 'Check');
    const disabledAssertions = original.tests.filter((test) => !test.enabled);
    const disabledAssertion = disabledAssertions[0];
    if (!disabledAssertion) throw new Error('missing disabled assertion');
    const warnings: string[] = [];
    const document = exportPostmanCollection(collection, warnings) as Record<string, any>;
    expect(warnings).toEqual([]);
    const item = (document['item'] as Record<string, any>[])[0];
    const testEvent = (item['event'] as Record<string, any>[]).find(
      (event) => event['listen'] === 'test',
    );
    if (!testEvent) throw new Error('missing test event');
    const source = (testEvent['script']['exec'] as string[]).join('\n');
    expect(source).not.toContain('pm.response.to.have.status(500)');
    const markerLines = source
      .split('\n')
      .filter((line) => line.trim().startsWith('// htk:disabled-assertion '));
    expect(markerLines).toHaveLength(2);
    expect(
      markerLines.map((line) =>
        JSON.parse(line.trim().slice('// htk:disabled-assertion '.length)),
      ),
    ).toEqual(
      disabledAssertions.map((assertion) => ({
        id: assertion.id,
        name: assertion.name,
        type: assertion.type,
        target: assertion.target,
        operator: assertion.operator,
        expected: assertion.expected,
        enabled: false,
      })),
    );

    const imported = importPostmanCollection(JSON.stringify(document));
    expect(imported.warnings).toEqual([]);
    const request = requestFrom(imported.collection, 'Check');
    expect(request.tests).toHaveLength(17);
    expect(request.tests.filter((test) => !test.enabled)).toEqual(disabledAssertions);
    expect(request.tests.slice(0, 15).every((test) => test.enabled)).toBe(true);

    const evaluated = evaluateApiAssertions(request.tests, {
      status: 200,
      durationMs: 100,
      headers: [{ key: 'Content-Type', value: 'application/json' }],
      body: JSON.stringify(sampleBody),
      contentType: 'application/json',
    });
    expect(evaluated).toHaveLength(15);
    expect(evaluated.some((result) => result.assertionId === disabledAssertion.id)).toBe(false);
  });

  it('keeps custom post-response scripts functional when combined with assertions and extracts', async () => {
    const collection = parseCollection({
      id: 'col_scripts_mix',
      name: 'Script mix',
      updatedAtUnixMs: 1,
      document: JSON.stringify({
        version: 3,
        id: 'col_scripts_mix',
        name: 'Script mix',
        items: [
          {
            type: 'request',
            id: 'req_mix',
            name: 'Mixed',
            method: 'GET',
            url: 'https://api.test/items',
            scripts: { postResponse: 'console.log("custom post");' },
            tests: [
              { id: 'a1', name: 'Status OK', type: 'status', operator: 'equals', expected: '200', enabled: true },
              { id: 'a2', name: 'Token path', type: 'body', operator: 'jsonPathEquals', target: 'data.token', expected: '"abc"', enabled: true },
              { id: 'a3', name: 'Never 500', type: 'status', operator: 'equals', expected: '500', enabled: false },
            ],
            extract: [{ id: 'e1', name: 'token', source: 'json', path: 'data.token' }],
          },
        ],
      }),
    });
    const request = requestFrom(collection, 'Mixed');
    const exported = encodePostmanCollection(collection);
    const exportedDoc = JSON.parse(exported) as Record<string, any>;
    const exportedEvent = ((exportedDoc['item'][0]['event'] as Record<string, any>[]).find(
      (event) => event['listen'] === 'test',
    ) ?? {}) as Record<string, any>;
    const exportedSource = (exportedEvent['script']['exec'] as string[]).join('\n');
    expect(exportedSource).toContain('console.log("custom post");');
    expect(exportedSource).toContain('pm.test("Status OK"');
    expect(exportedSource).toContain(
      'pm.collectionVariables.set("token", pm.response.json().data.token);',
    );
    expect(exportedSource).toContain('// htk:disabled-assertion ');
    expect(exportedSource).not.toContain('pm.response.to.have.status(500)');

    const result = await runApiScripts({
      phase: 'post-response',
      scripts: [{ scope: 'request', name: 'Mixed', source: exportedSource }],
      request,
      response: {
        status: 200,
        headers: [
          { name: 'content-type', value: 'application/json' },
          { name: 'etag', value: 'w/123' },
        ],
        bodyBase64: utf8ToBase64(JSON.stringify(sampleBody)),
        trailers: [],
        durationMs: 100,
        finalUrl: 'https://api.test/items',
        redirectCount: 0,
        protocol: 'http/1.1',
        error: '',
        redirectSetCookies: [],
      },
      variables: {
        environment: { id: 'env_mix', name: 'Env', values: {} },
        collection: {},
        globals: {},
        request: {},
        runtime: {},
        iteration: {},
      },
      info: {
        requestId: 'req_mix',
        requestName: 'Mixed',
        iteration: 1,
        iterationCount: 1,
        location: ['Script mix', 'Mixed'],
      },
      sendRequest: async () => {
        throw new Error('unexpected sendRequest');
      },
    });
    expect(result.error).toBeNull();
    expect(result.logs.some((log) => log.message.includes('custom post'))).toBe(true);
    expect(result.tests.every((test) => test.passed)).toBe(true);
    expect(result.variables.collection).toContainEqual({
      kind: 'set',
      key: 'token',
      value: 'abc',
    });

    const imported = importPostmanCollection(exported);
    const reimported = requestFrom(imported.collection, 'Mixed');
    expect(reimported.scripts.postResponse).toBe('console.log("custom post");');
    expect(reimported.tests).toHaveLength(3);
    expect(reimported.tests.map((test) => test.operator)).toEqual([
      'equals',
      'jsonPathEquals',
      'equals',
    ]);
    expect(reimported.tests[2]).toMatchObject({
      id: 'a3',
      name: 'Never 500',
      type: 'status',
      expected: '500',
      enabled: false,
    });
    expect(reimported.extract).toEqual([
      expect.objectContaining({ name: 'token', source: 'json', path: 'data.token' }),
    ]);
  });
});
