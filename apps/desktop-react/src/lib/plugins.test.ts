import { describe, expect, it } from 'vitest';
import {
  PluginStore,
  PluginTransformException,
  buildPluginHookInput,
  newPluginId,
  parsePluginHooks,
  pluginWorkerScript,
  pluginExportExtensionFor,
  pluginFromJson,
  runHookSource,
  runPluginHook,
  safePluginExportFilename,
  suggestedPluginExportFilename,
  transformRequestWithPlugins,
  transformResponseWithPlugins,
  validatePlugin,
  type Plugin,
  type PluginResponseView,
} from './plugins';
import { MemoryStorage } from './stores';

function plugin(overrides: Partial<Plugin> = {}): Plugin {
  return {
    id: 'p1',
    name: 'Test plugin',
    description: '',
    enabled: true,
    source: 'async function hook(input) { return "ok"; }',
    hooks: ['exchange'],
    ...overrides,
  };
}

describe('plugin model and store', () => {
  it('parses tolerant JSON and normalises hooks', () => {
    expect(pluginFromJson(null)).toBeNull();
    expect(pluginFromJson({ name: 'no id' })).toBeNull();
    const parsed = pluginFromJson({
      id: ' demo ',
      name: '',
      description: 42,
      enabled: 'yes',
      source: 'x',
      hooks: [' Exchange ', 'exchange', 'VIEW'],
    })!;
    expect(parsed).toEqual({
      id: 'demo',
      name: 'demo',
      description: '',
      enabled: true,
      source: 'x',
      hooks: ['exchange', 'view'],
    });
    expect(parsePluginHooks('exchange, view  request\nview')).toEqual([
      'exchange',
      'view',
      'request',
    ]);
  });

  it('generates readable ids and validates plugins', () => {
    const id = newPluginId('My Cool Plugin!', new Date(1000));
    expect(id).toMatch(/^my-cool-plugin-[a-z0-9]+$/);
    expect(newPluginId('!!!', new Date(1000))).toMatch(/^plugin-/);
    expect(validatePlugin(plugin())).toBeNull();
    expect(validatePlugin(plugin({ name: ' ' }))).toContain('Name');
    expect(validatePlugin(plugin({ hooks: [] }))).toContain('hook');
    expect(validatePlugin(plugin({ hooks: ['bogus'] }))).toContain('Unknown hook');
    expect(validatePlugin(plugin({ source: '' }))).toContain('source');
  });

  it('round-trips plugins.json and tolerates malformed files', async () => {
    const storage = new MemoryStorage();
    const store = new PluginStore(storage);
    await store.save([plugin({ hooks: ['exchange', 'view'] })]);
    const text = (await storage.read('plugins.json'))!;
    expect(JSON.parse(text)).toMatchObject({
      version: 1,
      plugins: [{ id: 'p1', hooks: ['exchange', 'view'] }],
    });
    expect(await store.load()).toHaveLength(1);

    await storage.write('plugins.json', JSON.stringify([{ id: 'a' }, { id: 'a' }, { name: 'bad' }]));
    const loaded = await store.load();
    expect(loaded.map((item) => item.id)).toEqual(['a']);
    await storage.write('plugins.json', 'not json');
    expect(await store.load()).toEqual([]);
  });
});

describe('plugin hook input and runner', () => {
  it('redacts headers, URL and body while capping lengths', () => {
    const input = buildPluginHookInput({
      exchange: {
        id: 'e1',
        method: 'POST',
        url: 'https://user:pass@api.example.com/v1/items?token=secret&q=1',
        host: 'api.example.com',
        path: '/v1/items?token=secret&q=1',
        scheme: 'https',
        protocol: 'h2',
        status: 200,
        durationMs: 12,
        requestHeaders: {
          Authorization: 'Bearer abc.def.ghi',
          Cookie: 'sid=1',
          'Content-Type': 'application/json',
          'X-Long': 'x'.repeat(2000),
        },
        responseHeaders: { 'Content-Type': 'application/json' },
        requestBody: JSON.stringify({ password: 'hunter2', ok: true }),
        responseBody: '{"token":"abc","value":1}',
      },
      hook: 'exchange',
    });
    expect(input.hook).toBe('exchange');
    const exchange = input.exchange as Record<string, any>;
    expect(exchange.url).toContain('token=[redacted]');
    expect(exchange.url).not.toContain('secret');
    expect(exchange.url).not.toContain('user:pass');
    const req = exchange.request;
    expect(req.headers.Authorization).toBe('[redacted]');
    expect(req.headers.Cookie).toBe('[redacted]');
    expect(req.headers['X-Long'].length).toBeLessThan(1030);
    expect(req.body).toContain('[redacted]');
    expect(req.body).not.toContain('hunter2');
    expect(exchange.response.body).toContain('[redacted]');
  });

  it('runs a successful hook, normalises output and reports errors/timeouts', async () => {
    const ok = await runHookSource({
      source: 'async function hook(input) { return { status: input.status }; }',
      input: { status: 200 },
      forceInProcess: true,
    });
    expect(ok).toEqual({
      ok: true,
      output: JSON.stringify({ status: 200 }, null, 2),
      error: null,
      timedOut: false,
    });
    const str = await runHookSource({
      source: 'window.hook = async (input) => `hi ${input.name}`;',
      input: { name: 'there' },
      forceInProcess: true,
    });
    expect(str.output).toBe('hi there');
    const thrown = await runHookSource({
      source: 'async function hook() { throw new Error("nope"); }',
      input: {},
      forceInProcess: true,
    });
    expect(thrown.ok).toBe(false);
    expect(thrown.error).toContain('nope');
    const missing = await runHookSource({ source: 'const x = 1;', input: {}, forceInProcess: true });
    expect(missing.ok).toBe(false);
    const timedOut = await runHookSource({
      source: 'async function hook() { await new Promise(r => setTimeout(r, 250)); return "late"; }',
      input: {},
      timeoutMs: 20,
      forceInProcess: true,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    const denied = await runHookSource({
      source: 'async function hook() { return fetch("https://example.com"); }',
      input: {},
      forceInProcess: true,
    });
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain('Network access is disabled');
  });

  it('validates enabled state and declared hooks before running', async () => {
    const disabled = await runPluginHook({
      plugin: plugin({ enabled: false }),
      input: {},
      hook: 'exchange',
      forceInProcess: true,
    });
    expect(disabled.error).toContain('disabled');
    const undeclared = await runPluginHook({
      plugin: plugin({ hooks: ['view'] }),
      input: {},
      hook: 'exchange',
      forceInProcess: true,
    });
    expect(undeclared.error).toContain('does not declare');
    const result = await runPluginHook({
      plugin: plugin({ source: 'async function hook() { return 42; }' }),
      input: {},
      hook: 'exchange',
      forceInProcess: true,
    });
    expect(result.ok).toBe(true);
    expect(result.output).toBe('42');
  });
});

describe('plugin request/response transforms', () => {
  it('transforms request headers/url/body through the hook contract', async () => {
    const addHeaderPlugin = plugin({
      hooks: ['request'],
      source: `async function hook(input) {
        const headers = input.request.headers.filter(h => h.name.toLowerCase() !== 'x-old');
        headers.push({ name: 'X-Added', value: '1' });
        return {
          request: {
            url: input.request.url + '?transformed=1',
            headers,
            body: { mode: 'json', text: '{"changed":true}' },
          },
        };
      }`,
    });
    const next = await transformRequestWithPlugins(
      {
        method: 'POST',
        url: 'https://api.example.com/items',
        headers: [
          { name: 'X-Old', value: 'yes' },
          { name: 'Content-Type', value: 'application/json' },
        ],
        body: { mode: 'json', text: '{"a":1}' },
        settings: { timeout_ms: 1000 },
      },
      [addHeaderPlugin],
      { forceInProcess: true },
    );
    expect(next.url).toBe('https://api.example.com/items?transformed=1');
    expect(next.headers).toEqual([
      { name: 'Content-Type', value: 'application/json' },
      { name: 'X-Added', value: '1' },
    ]);
    expect(next.body).toEqual({ mode: 'json', text: '{"changed":true}' });
    expect(next.settings).toEqual({ timeout_ms: 1000 });
  });

  it('validates transform output and transforms responses', async () => {
    const bad = plugin({
      hooks: ['request'],
      source: 'async function hook() { return []; }',
    });
    await expect(
      transformRequestWithPlugins(
        {
          method: 'GET',
          url: 'https://api.example.com',
          headers: [],
          body: { mode: 'none' },
        },
        [bad],
        { forceInProcess: true },
      ),
    ).rejects.toBeInstanceOf(PluginTransformException);

    const responsePlugin = plugin({
      hooks: ['response'],
      source: `async function hook(input) {
        const body = btoa('{"patched":true}');
        return { status: 201, headers: { 'content-type': 'application/json', 'X-Plugin': '1' }, bodyBase64: body, contentType: 'application/json' };
      }`,
    });
    const response: PluginResponseView = {
      status: 200,
      headers: [{ name: 'content-type', value: 'text/plain' }],
      bodyBase64: btoa('{"ok":true}'),
    };
    const next = await transformResponseWithPlugins(response, [responsePlugin], {
      forceInProcess: true,
    });
    expect(next.status).toBe(201);
    expect(next.headers).toEqual([
      { name: 'X-Plugin', value: '1' },
      { name: 'Content-Type', value: 'application/json' },
    ]);
    expect(atob(next.bodyBase64)).toBe('{"patched":true}');
  });
});

describe('plugin export helpers', () => {
  it('detects extensions and sanitises filenames', () => {
    expect(pluginExportExtensionFor('{"a":1}')).toBe('json');
    expect(pluginExportExtensionFor('<!doctype html><html></html>')).toBe('html');
    expect(pluginExportExtensionFor('a,b\n1,2')).toBe('csv');
    expect(pluginExportExtensionFor('a\tb\n1\t2')).toBe('tsv');
    expect(pluginExportExtensionFor('# Heading\n\n- item')).toBe('md');
    expect(pluginExportExtensionFor('plain words')).toBe('txt');
    expect(pluginExportExtensionFor('')).toBe('md');

    expect(safePluginExportFilename('../../evil<>:"|?*.md')).toBe('evil-------.md');
    expect(safePluginExportFilename('report', 'json')).toBe('report.json');
    expect(safePluginExportFilename('...', 'md')).toBe('plugin-export.md');
    expect(
      suggestedPluginExportFilename({
        pluginName: 'Export CSV!',
        exchangeLabel: 'GET api.example.com/items',
        output: 'a,b\n1,2',
      }),
    ).toBe('export-csv-get-api-example-com-items.csv');
  });
});

describe('pluginWorkerScript', () => {
  async function run(source: string, input: unknown) {
    const posted: { ok: boolean; output?: string; error?: string }[] = [];
    const scope: Record<string, unknown> = {
      fetch: () => 'network',
      navigator: {},
      postMessage: (value: (typeof posted)[number]) => posted.push(value),
    };
    const script = pluginWorkerScript(source);
    // The app's content security policy rejects string evaluation.
    expect(script).not.toMatch(/new Function|\beval\(/);
    new Function('self', script)(scope);
    await (scope.onmessage as (event: unknown) => Promise<void>)({ data: { id: '1', input } });
    return { scope, result: posted[0] };
  }

  it('runs both hook styles and removes network access', async () => {
    const named = await run('async function hook(input) { return { n: input.n + 1 }; } // end', { n: 1 });
    expect(JSON.parse(named.result.output ?? '')).toEqual({ n: 2 });
    expect((await run('window.hook = async () => "hi";', {})).result.output).toBe('hi');
    expect(() => (named.scope.fetch as () => void)()).toThrow('disabled');
    const missing = await run('const x = 1;', {});
    expect(missing.result.error).toContain('must define');
  });
});
