import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ApiSendResponse } from '@shared/contract';
import { collectionToDocument, makeNewRequest, parseCollection, type RequestModel } from '../api-model';
import { utf8ToBase64 } from './encoding';
import { importRequestly } from './importers/requestly';
import { runApiScripts } from './scripts';
import { runApiScriptsIsolated } from './script-runner';
import { buildScriptModuleSource } from './script-worker-source';
import { ScriptBuffer } from './script-buffer';
import { createScriptRequire } from './script-require';
import { base64ToBytes, bytesToUtf8 } from './encoding';

function testRequest(partial: Partial<RequestModel> = {}): RequestModel {
  return {
    ...makeNewRequest('Run', { method: 'GET', url: 'https://api.test/x' }),
    id: 'req_script_require',
    ...partial,
  };
}

function scriptInput(source: string, extra: Partial<Parameters<typeof runApiScripts>[0]> = {}) {
  return {
    phase: 'pre-request' as const,
    scripts: [{ scope: 'request' as const, name: 'Run', source }],
    request: testRequest(),
    variables: {
      environment: null,
      collection: {},
      globals: {},
      request: {},
      runtime: {},
      iteration: {},
    },
    info: {
      requestId: 'req_script_require',
      requestName: 'Run',
      iteration: 1,
      iterationCount: 1,
      location: ['Collection', 'Run'],
    },
    sendRequest: vi.fn(async () => ({
      status: 200,
      statusText: 'OK',
      headers: [{ name: 'content-type', value: 'application/json' }],
      bodyBase64: utf8ToBase64('{"ok":true,"echo":"hello"}'),
      durationMs: 3,
    })),
    ...extra,
  };
}

function response(partial: Partial<ApiSendResponse> = {}): ApiSendResponse {
  return {
    status: 200,
    headers: [{ name: 'content-type', value: 'application/json' }],
    bodyBase64: utf8ToBase64('{"ok":true}'),
    trailers: [],
    durationMs: 2,
    finalUrl: 'https://api.test/x',
    redirectCount: 0,
    protocol: 'http/1.1',
    error: '',
    redirectSetCookies: [],
    ...partial,
  };
}

async function evaluateBrowserStyle(
  source: string,
  paramNames: string[],
  args: unknown[],
): Promise<void> {
  const wrapped = buildScriptModuleSource(source, paramNames);
  const dataUrl = `data:text/javascript;base64,${btoa(
    unescape(encodeURIComponent(wrapped)),
  )}`;
  const module = (await import(/* @vite-ignore */ dataUrl)) as {
    default?: (...values: unknown[]) => unknown;
  };
  if (typeof module.default !== 'function') throw new Error('Missing browser-style script function');
  await module.default(...args);
}

describe('API script require() runtime', () => {
  it('implements synchronous crypto hashes/HMAC/random matching Node crypto vectors', () => {
    const scriptRequire = createScriptRequire({ sendRequest: async () => { throw new Error('unused'); } });
    interface HashLike {
      update: (data: string | Uint8Array, encoding?: string) => HashLike;
      digest: (encoding: string) => string;
    }
    const crypto = scriptRequire('crypto') as {
      createHash: (algorithm: string) => HashLike;
      createHmac: (algorithm: string, key: string) => HashLike;
      randomBytes: (size: number) => ScriptBuffer;
      randomUUID: () => string;
    };
    const messages = ['', 'hello', 'héllo ✓', 'a'.repeat(200)];
    for (const algorithm of ['md5', 'sha1', 'sha256', 'sha512'] as const) {
      for (const message of messages) {
        expect(crypto.createHash(algorithm).update(message).digest('hex')).toBe(
          createHash(algorithm).update(message).digest('hex'),
        );
        expect(crypto.createHash(algorithm).update(message).digest('base64')).toBe(
          createHash(algorithm).update(message).digest('base64'),
        );
      }
      expect(crypto.createHmac(algorithm, 'secret-key').update('payload').digest('hex')).toBe(
        createHmac(algorithm, 'secret-key').update('payload').digest('hex'),
      );
      const longKey = 'k'.repeat(200);
      expect(crypto.createHmac(algorithm, longKey).update('payload').digest('hex')).toBe(
        createHmac(algorithm, longKey).update('payload').digest('hex'),
      );
    }
    const random = crypto.randomBytes(16);
    expect(random).toBeInstanceOf(Uint8Array);
    expect(random.length).toBe(16);
    expect(crypto.randomUUID()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('supports buffer/base64/hex/url/querystring/util/uuid/lodash/crypto-js/moment/dayjs/qs shims', async () => {
    const result = await runApiScripts(
      scriptInput(`
        const { Buffer } = require('buffer');
        const crypto = require('crypto');
        const util = require('util');
        const assert = require('assert');
        const { URL, URLSearchParams, parse } = require('url');
        const querystring = require('querystring');
        const _ = require('lodash');
        const get = require('lodash.get');
        const CryptoJS = require('crypto-js');
        const hex = require('crypto-js/enc-hex');
        const uuid = require('uuid');
        const moment = require('moment');
        const dayjs = require('dayjs');
        const qs = require('qs');
        const queryString = require('query-string');
        const atobFn = require('atob');
        const btoaFn = require('btoa');

        const encoded = Buffer.from('héllo', 'utf8').toString('base64');
        console.log('buffer', encoded, Buffer.from(encoded, 'base64').toString('utf8'));
        console.log('hex', Buffer.from([1, 16, 255]).toString('hex'));
        console.log('hash', crypto.createHash('sha256').update('hello').digest('hex'));
        console.log('hmac', crypto.createHmac('sha256', 'k').update('data').digest('hex'));

        const parsedUrl = new URL('https://api.test/path?a=1&b=2');
        parsedUrl.searchParams.set('c', '3');
        console.log('url', parsedUrl.hostname, parsedUrl.searchParams.get('a'), parse('/x?y=1', true).query.y);
        console.log('query', querystring.stringify({ a: [1, 2], b: 'x y' }), JSON.stringify(querystring.parse('a=1&a=2&b=x+y')));
        console.log('util', util.format('%s=%d', 'n', 42), util.inspect({ a: 1 }));

        const item = { a: { b: [{ c: 7 }] } };
        _.set(item, 'a.b[0].d', 9);
        console.log('lodash', get(item, 'a.b[0].c'), item.a.b[0].d, _.camelCase('hello world'), _.uniq([1, 1, 2]).join(','));
        console.log('lodash-extra', _.map([1, 2, 3], (n) => n * 2).join(','), _.isEmpty({}), _.cloneDeep(item).a.b[0].c);

        console.log('cryptojs', CryptoJS.SHA256('hello').toString(), CryptoJS.MD5('hello').toString(hex));
        console.log('cryptojs-hmac', CryptoJS.HmacSHA256('data', 'k').toString(CryptoJS.enc.Hex));
        const id = uuid();
        console.log('uuid', uuid.validate(id), uuid.version(id), uuid.v4() !== id, uuid.NIL);
        console.log('uuid5', uuid.v5('example.com', uuid.DNS));

        const m = moment('2024-03-05T06:07:08.009Z').utc();
        console.log('moment', m.format('YYYY-MM-DD HH:mm:ss.SSS'), moment.utc('2024-01-31').add(1, 'month').format('YYYY-MM-DD'));
        const d = dayjs('2024-03-05T06:07:08.009Z').utc();
        console.log('dayjs', d.format('YYYY-MM-DD HH:mm:ss'), dayjs.utc('2024-01-31').add(1, 'month').format('YYYY-MM-DD'));
        console.log('qs', qs.stringify({ a: [1, 2], b: { c: 'x' } }), JSON.stringify(qs.parse('a=1&a=2&b[c]=x')));
        console.log('qs-arrays', JSON.stringify(qs.parse('a[]=1&a[]=2&n[m][x]=y')));
        console.log('query-string', queryString.stringify({ a: [1, 2] }, { arrayFormat: 'bracket' }), JSON.stringify(queryString.parse('a=1&a=2')));
        console.log('atob-btoa', atobFn('aGk='), btoaFn('hi'), typeof require('node:crypto').createHash);
        assert.strictEqual(_.get(item, 'a.b[0].c'), 7);
        console.log('ok', Buffer.isBuffer(Buffer.alloc(2)));
      `),
    );
    expect(result.error).toBeNull();
    const messages = result.logs.map((entry) => entry.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        'buffer aMOpbGxv héllo',
        'hex 0110ff',
        `hash ${createHash('sha256').update('hello').digest('hex')}`,
        `hmac ${createHmac('sha256', 'k').update('data').digest('hex')}`,
        'url api.test 1 1',
        'query a=1&a=2&b=x%20y {"a":["1","2"],"b":"x y"}',
        "util n=42 { a: 1 }",
        'lodash 7 9 helloWorld 1,2',
        'lodash-extra 2,4,6 true 7',
        `cryptojs ${createHash('sha256').update('hello').digest('hex')} ${createHash('md5').update('hello').digest('hex')}`,
        `cryptojs-hmac ${createHmac('sha256', 'k').update('data').digest('hex')}`,
        expect.stringMatching(/^uuid true 4 true 00000000-0000-0000-0000-000000000000$/),
        'moment 2024-03-05 06:07:08.009 2024-02-29',
        'dayjs 2024-03-05 06:07:08 2024-02-29',
        expect.stringContaining('a%5B0%5D=1&a%5B1%5D=2&b%5Bc%5D=x'),
        'qs-arrays {"a":["1","2"],"n":{"m":{"x":"y"}}}',
        'query-string a%5B%5D=1&a%5B%5D=2 {"a":["1","2"]}',
        'atob-btoa hi aGk= function',
        'ok true',
      ]),
    );
    expect(messages.some((message) => message.startsWith('uuid5 '))).toBe(true);
  });

  it('runs the same shims through the browser-style ESM wrapper and Node worker', async () => {
    const source = `
      const crypto = require('crypto');
      const { Buffer } = require('buffer');
      const _ = require('lodash');
      const uuid = require('uuid');
      rq.variables.set('digest', crypto.createHash('sha256').update('hello').digest('hex'));
      rq.variables.set('b64', Buffer.from('hello').toString('base64'));
      rq.variables.set('lodash', _.get({ a: { b: 3 } }, 'a.b'));
      rq.variables.set('uuid', uuid.validate(uuid.v4()));
      console.log('shims', rq.variables.get('digest'), rq.variables.get('b64'), rq.variables.get('lodash'), rq.variables.get('uuid'));
    `;
    const browserResult = await runApiScripts(scriptInput(source, { evaluate: evaluateBrowserStyle }));
    expect(browserResult.error).toBeNull();
    expect(browserResult.variables.runtime).toEqual(
      expect.arrayContaining([
        { kind: 'set', key: 'digest', value: createHash('sha256').update('hello').digest('hex') },
        { kind: 'set', key: 'b64', value: 'aGVsbG8=' },
        { kind: 'set', key: 'lodash', value: 3 },
        { kind: 'set', key: 'uuid', value: true },
      ]),
    );
    expect(browserResult.logs.map((log) => log.message)).toContain(
      `shims ${createHash('sha256').update('hello').digest('hex')} aGVsbG8= 3 true`,
    );

    const nodeWorkerResult = await runApiScriptsIsolated(scriptInput(source), {
      timeoutMs: 2_000,
      hardTimeoutMs: 4_000,
    });
    expect(nodeWorkerResult.error).toBeNull();
    expect(nodeWorkerResult.variables.runtime).toEqual(browserResult.variables.runtime);
  });

  it('keeps unsafe Node modules blocked with clear errors in process, browser wrapper and Node worker', async () => {
    const source = `
      const blocked = [];
      for (const name of ['fs', 'node:fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'os', 'vm', 'worker_threads', 'module']) {
        try {
          require(name);
          blocked.push(name + ':LOADED');
        } catch (error) {
          blocked.push(name + ':' + error.message);
        }
      }
      try {
        require('definitely-not-a-package');
        blocked.push('unknown:LOADED');
      } catch (error) {
        blocked.push('unknown:' + error.message);
      }
      rq.variables.set('blocked', blocked.join('|'));
    `;
    const inProcess = await runApiScripts(scriptInput(source));
    expect(inProcess.error).toBeNull();
    const browser = await runApiScripts(scriptInput(source, { evaluate: evaluateBrowserStyle }));
    expect(browser.error).toBeNull();
    const nodeWorker = await runApiScriptsIsolated(scriptInput(source), {
      timeoutMs: 2_000,
      hardTimeoutMs: 4_000,
    });
    expect(nodeWorker.error).toBeNull();
    for (const result of [inProcess, browser, nodeWorker]) {
      const value = String(
        result.variables.runtime.find((op) => op.key === 'blocked')?.value ?? '',
      );
      expect(value).not.toContain('LOADED');
      expect(value).toContain('fs:');
      expect(value).toContain('blocked in the API script sandbox');
      expect(value).toContain('child_process:');
      expect(value).toContain('net:');
      expect(value).toContain('http:');
      expect(value).toContain('unknown:');
      expect(value).toContain('arbitrary Node/npm modules are not loaded');
      expect(value).not.toContain('sandbox.Math');
    }

    const uncaught = await runApiScripts(scriptInput(`require('child_process').execSync('whoami');`));
    expect(uncaught.error).toContain('child_process');
    expect(uncaught.error).toContain('blocked in the API script sandbox');
  });

  it('routes axios shim requests through sendRequest in process and Node worker', async () => {
    const source = `
      const axios = require('axios');
      const res = await axios.post('https://api.test/echo', { hello: 'world' }, { headers: { 'X-Test': '1' }, params: { q: 'a b' } });
      console.log('axios', res.status, res.data.ok, res.data.echo, res.headers['content-type']);
      const instance = axios.create({ baseURL: 'https://api.test' });
      const other = await instance.get('/other');
      console.log('instance', other.status, other.data.ok);
    `;
    const inProcessSend = vi.fn(async (_request: unknown) => ({
      status: 200,
      statusText: 'OK',
      headers: [{ name: 'content-type', value: 'application/json' }],
      bodyBase64: utf8ToBase64('{"ok":true,"echo":"hello"}'),
      durationMs: 2,
    }));
    const inProcess = await runApiScripts(scriptInput(source, { sendRequest: inProcessSend }));
    expect(inProcess.error).toBeNull();
    expect(inProcess.logs.map((log) => log.message)).toEqual([
      'axios 200 true hello application/json',
      'instance 200 true',
    ]);
    expect(inProcessSend).toHaveBeenCalledTimes(2);
    const firstCall = inProcessSend.mock.calls[0][0] as {
      url: string;
      method: string;
      headers: Record<string, string>;
      bodyBase64?: string;
    };
    expect(firstCall).toMatchObject({
      url: 'https://api.test/echo?q=a%20b',
      method: 'POST',
      headers: expect.objectContaining({ 'X-Test': '1', 'Content-Type': 'application/json' }),
    });
    expect(bytesToUtf8(base64ToBytes(firstCall.bodyBase64 ?? ''))).toBe('{"hello":"world"}');

    const workerSend = vi.fn(async (_request: unknown) => ({
      status: 200,
      statusText: 'OK',
      headers: [{ name: 'content-type', value: 'application/json' }],
      bodyBase64: utf8ToBase64('{"ok":true,"echo":"hello"}'),
      durationMs: 2,
    }));
    const nodeWorker = await runApiScriptsIsolated(scriptInput(source, { sendRequest: workerSend }), {
      timeoutMs: 2_000,
      hardTimeoutMs: 4_000,
    });
    expect(nodeWorker.error).toBeNull();
    expect(nodeWorker.logs.map((log) => log.message)).toEqual([
      'axios 200 true hello application/json',
      'instance 200 true',
    ]);
    expect(workerSend).toHaveBeenCalledTimes(2);
  });

  it('does not expose Node process/module globals in Node worker scripts', async () => {
    const result = await runApiScriptsIsolated(
      scriptInput(`
        console.log('globals', typeof process, typeof module, typeof exports, typeof __dirname, typeof globalThis);
        console.log('buffer', typeof Buffer, Buffer.isBuffer(Buffer.from('x')));
        console.log('require', typeof require);
      `),
      { timeoutMs: 2_000, hardTimeoutMs: 4_000 },
    );
    expect(result.error).toBeNull();
    expect(result.logs.map((log) => log.message)).toEqual([
      'globals undefined undefined undefined undefined undefined',
      'buffer function true',
      'require function',
    ]);
  });
});

describe('Requestly custom package require() integration', () => {
  function requestlyDocument(packages: Array<{ name: string; content: string }>, script: string) {
    return JSON.stringify({
      meta: { version: '1.1.0' },
      records: [
        { id: 'col_pkg', type: 'collection', name: 'Packages' },
        {
          id: 'req_pkg',
          type: 'api',
          parentId: 'col_pkg',
          name: 'Signed',
          data: {
            type: 'http',
            request: { method: 'GET', url: 'https://api.test/data' },
            scripts: { preRequest: script },
          },
        },
      ],
      packages,
    });
  }

  it('supports cycles, relative paths, exports/module.exports, caching and failure cleanup', async () => {
    const result = importRequestly(
      requestlyDocument(
        [
          {
            name: 'a',
            content: `
              exports.name = 'a-start';
              const b = require('./b.js');
              exports.bName = b.name;
              exports.fromCycle = b.seenA;
              exports.id = module.id;
              module.exports.finish = () => 'a:' + b.name;
            `,
          },
          {
            name: 'b',
            content: `
              const a = require('a');
              exports.name = 'b';
              exports.seenA = a.name;
              const again = require('./a.js');
              exports.sameA = again === a;
            `,
          },
          {
            name: 'c',
            content: `
              const b = require('./b');
              module.exports = { b, fn: () => 'c:' + b.name };
            `,
          },
          {
            name: 'broken',
            content: `
              exports.partial = true;
              require('./broken-dep');
            `,
          },
          {
            name: 'broken-dep',
            content: `throw new Error('boom from dep');`,
          },
        ],
        `
          const a = require('a.js');
          const c = require('./c');
          const aAgain = require('a');
          const out = {};
          out.a = a.name + ':' + a.fromCycle + ':' + a.id + ':' + a.finish();
          out.same = a === aAgain;
          out.b = c.b.sameA;
          out.c = c.fn();
          try { require('broken'); } catch (error) { out.broken = error.message; }
          try { require('broken'); } catch (error) { out.brokenAgain = error.message; }
          try { require('broken-dep'); } catch (error) { out.dep = error.message; }
          try { require('missing-package'); } catch (error) { out.missing = error.message; }
          rq.variables.set('out', out);
        `,
      ),
    );

    expect(
      result.warnings.some((warning) =>
        warning.includes('custom package "broken"') && warning.includes('broken-dep'),
      ),
    ).toBe(false);
    const request = result.collections[0].items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    const run = await runApiScripts(
      scriptInput(request.scripts.preRequest).scripts.length > 0
        ? {
            ...scriptInput(request.scripts.preRequest),
            request,
            scripts: [{ scope: 'request', name: request.name, source: request.scripts.preRequest }],
          }
        : scriptInput(''),
    );
    expect(run.error).toBeNull();
    const rawOut = run.variables.runtime.find((op) => op.key === 'out')?.value;
    const out = typeof rawOut === 'string' ? JSON.parse(rawOut) : rawOut;
    expect(out).toEqual({
      a: 'a-start:a-start:a:a:b',
      same: true,
      b: true,
      c: 'c:b',
      broken: 'boom from dep',
      brokenAgain: 'boom from dep',
      dep: 'boom from dep',
      missing: expect.stringContaining('Cannot find module "missing-package"'),
    });
  });

  it('uses built-in and npm shims inside imported packages in browser-style and Node worker runs', async () => {
    const result = importRequestly(
      requestlyDocument(
        [
          {
            name: 'crypto-helper',
            content: `
              const crypto = require('crypto');
              const { Buffer } = require('buffer');
              const _ = require('lodash');
              const CryptoJS = require('crypto-js');
              const uuid = require('uuid');
              module.exports = {
                sign: (text) => crypto.createHmac('sha256', 'secret').update(text).digest('hex'),
                b64: (text) => Buffer.from(text).toString('base64'),
                pick: (obj) => _.get(obj, 'nested.value'),
                sha: (text) => CryptoJS.SHA256(text).toString(),
                id: () => uuid.v4(),
              };
            `,
          },
        ],
        `
          const helper = require('crypto-helper.js');
          rq.variables.set('sig', helper.sign('payload'));
          rq.variables.set('b64', helper.b64('hi'));
          rq.variables.set('pick', helper.pick({ nested: { value: 42 } }));
          rq.variables.set('sha', helper.sha('payload'));
          rq.variables.set('id', helper.id());
          console.log('helper', helper.sign('payload'), helper.b64('hi'));
        `,
      ),
    );
    expect(result.warnings).toEqual([]);
    const collection = result.collections[0];
    // Persist and reload the collection like the app does before running scripts.
    const reloaded = parseCollection(collectionToDocument(collection));
    const request = reloaded.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    const source = request.scripts.preRequest;
    expect(source).toContain('__htkRequestlyRequire("crypto-helper")');

    const expectedSign = createHmac('sha256', 'secret').update('payload').digest('hex');
    const expectedSha = createHash('sha256').update('payload').digest('hex');

    const inProcess = await runApiScripts(
      scriptInput(source, {
        request,
        scripts: [{ scope: 'request', name: request.name, source }],
        variables: {
          environment: null,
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
          location: ['Packages', request.name],
        },
      }),
    );
    expect(inProcess.error).toBeNull();
    const runtime = Object.fromEntries(
      inProcess.variables.runtime
        .filter((op) => op.kind === 'set')
        .map((op) => [op.key, op.value]),
    );
    expect(runtime['sig']).toBe(expectedSign);
    expect(runtime['b64']).toBe('aGk=');
    expect(runtime['pick']).toBe(42);
    expect(runtime['sha']).toBe(expectedSha);
    expect(String(runtime['id'])).toMatch(/^[0-9a-f-]{36}$/);

    const browserStyle = await runApiScripts(
      scriptInput(source, {
        request,
        scripts: [{ scope: 'request', name: request.name, source }],
        evaluate: evaluateBrowserStyle,
      }),
    );
    expect(browserStyle.error).toBeNull();
    expect(browserStyle.variables.runtime.filter((op) => op.key !== 'id')).toEqual(
      inProcess.variables.runtime.filter((op) => op.key !== 'id'),
    );

    const nodeWorker = await runApiScriptsIsolated(
      scriptInput(source, {
        request,
        scripts: [{ scope: 'request', name: request.name, source }],
      }),
      { timeoutMs: 2_000, hardTimeoutMs: 4_000 },
    );
    expect(nodeWorker.error).toBeNull();
    expect(nodeWorker.logs.map((log) => log.message)).toContain(
      `helper ${expectedSign} aGk=`,
    );
    expect(nodeWorker.variables.runtime).toEqual(
      expect.arrayContaining([
        { kind: 'set', key: 'sig', value: expectedSign },
        { kind: 'set', key: 'b64', value: 'aGk=' },
        { kind: 'set', key: 'pick', value: 42 },
        { kind: 'set', key: 'sha', value: expectedSha },
      ]),
    );
  });

  it('reports blocked and unsupported requires accurately without warning on shimmed modules', async () => {
    const result = importRequestly(
      requestlyDocument(
        [
          {
            name: 'unsafe-helper',
            content: `
              const crypto = require('crypto');
              const fs = require('fs');
              const leftPad = require('left-pad');
              module.exports = { crypto, fs, leftPad };
            `,
          },
        ],
        `
          const helper = require('unsafe-helper');
          const moment = require('moment');
          const _ = require('lodash');
          try { require('child_process'); } catch (error) { console.log(error.message); }
          try { require('left-pad'); } catch (error) { console.log(error.message); }
          console.log(helper.crypto && typeof moment, typeof _, helper.fs, helper.leftPad);
        `,
      ),
    );
    const warnings = result.warnings.join('\n');
    expect(warnings).toContain('custom package "unsafe-helper"');
    expect(warnings).not.toMatch(/requires "crypto"|require\("moment"\)|require\("lodash"\)/);
    expect(warnings).toContain('custom package "unsafe-helper" requires "fs"');
    expect(warnings).toContain('blocked in HTK API scripts');
    expect(warnings).toContain('custom package "unsafe-helper" requires "left-pad"');
    expect(warnings).toContain('not available in HTK API scripts');
    expect(warnings).toContain('Requestly script (request "Signed" in "Packages" pre-request script) calls require("child_process")');
    expect(warnings).toContain('Requestly script (request "Signed" in "Packages" pre-request script) calls require("left-pad")');

    const request = result.collections[0].items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    const run = await runApiScripts(
      scriptInput(request.scripts.preRequest, {
        request,
        scripts: [{ scope: 'request', name: request.name, source: request.scripts.preRequest }],
      }),
    );
    expect(run.error).toContain('"fs"');
    expect(run.error).toContain('blocked');
  });
});
