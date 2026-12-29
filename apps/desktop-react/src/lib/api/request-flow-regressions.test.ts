import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addRequestToCollection,
  applyRequestUrlText,
  applySavedIdentity,
  buildSendDocumentWithContext,
  collectionToDocument,
  emptyAuth,
  flattenRequests,
  mergeUrlParams,
  newCollectionModel,
  parseCollection,
  requestFromHistoryDocument,
  requestUrlText,
  updateRequest,
  withLiveVariables,
  type RequestModel,
} from '../api-model';
import {
  deleteEnvironment,
  loadEnvironmentData,
  saveEnvironment,
  saveGlobals,
} from './environments';
import { reconcileCollections } from './merge-collections';
import { ScriptRuntimeVariables } from './scripts';

function setup(patch: Partial<RequestModel> = {}) {
  const added = addRequestToCollection(newCollectionModel('Demo'), 'Request');
  const request = { ...added.request, ...patch };
  return {
    collection: updateRequest(added.collection, request.id, () => request),
    request,
  };
}

function reload(request: RequestModel, collection = setup().collection) {
  const saved = collectionToDocument({ ...collection, items: [request] });
  return flattenRequests(parseCollection(saved, []))[0];
}

describe('URL bar and params stay in sync', () => {
  it('turns a typed query into params, and params into URL text', () => {
    const { request } = setup();
    const typed = applyRequestUrlText(request, 'https://x.test/search?q=red%20shoes');
    expect(typed.url).toBe('https://x.test/search');
    expect(typed.params).toMatchObject([{ key: 'q', value: 'red shoes', enabled: true }]);
    const withRow = {
      ...typed,
      params: [...typed.params, { key: 'page', value: '2', enabled: true }],
    };
    expect(requestUrlText(withRow)).toBe('https://x.test/search?q=red%20shoes&page=2');
  });

  it('sends and reloads both the typed query and the added param', () => {
    const { collection, request } = setup();
    const typed = applyRequestUrlText(request, 'https://x.test/search?q=shoes&wsdl');
    const full = {
      ...typed,
      params: [...typed.params, { key: 'page', value: '2', enabled: true }],
    };
    const expected = 'https://x.test/search?q=shoes&wsdl&page=2';
    expect(buildSendDocumentWithContext(collection, full).document.url).toBe(expected);
    expect(requestUrlText(reload(full))).toBe(expected);
  });

  it('keeps disabled rows and row identity while the URL is edited', () => {
    const { request } = setup({
      url: 'https://x.test/',
      params: [
        { id: 'a', key: 'q', value: '1', enabled: true },
        { id: 'b', key: 'off', value: '2', enabled: false },
      ],
    });
    const edited = applyRequestUrlText(request, 'https://x.test/?q=12');
    expect(edited.params).toEqual([
      { id: 'a', key: 'q', value: '12', enabled: true },
      { id: 'b', key: 'off', value: '2', enabled: false },
    ]);
    expect(applyRequestUrlText(edited, 'https://x.test/').params).toHaveLength(1);
    // A nameless entry must not leave a blank row behind on every keystroke.
    expect(applyRequestUrlText(edited, 'https://x.test/?=x').params).toHaveLength(1);
  });

  it('keeps a query that arrives inside the URL, without duplicating names', () => {
    const page = { key: 'page', value: '2', enabled: true };
    expect(mergeUrlParams('https://x.test/a?key=a,b#top', [page])).toBe(
      'https://x.test/a?key=a,b&page=2#top',
    );
    expect(mergeUrlParams('https://x.test/a?page=1', [page])).toBe('https://x.test/a?page=2');
  });

  it('recovers queries saved in the URL by earlier versions', () => {
    const { request } = setup({
      url: 'https://x.test/search?q=shoes',
      params: [{ key: 'page', value: '2', enabled: true }],
    });
    expect(requestUrlText(reload(request))).toBe('https://x.test/search?q=shoes&page=2');
  });

  it('leaves the query in WebSocket URLs, which have no params table', () => {
    const { request } = setup({ url: 'wss://x.test/live?token=1' });
    const socket = { ...request, body: { ...request.body, mode: 'websocket' as const } };
    expect(reload(socket).url).toBe('wss://x.test/live?token=1');
  });
});

describe('unsaved collection edits', () => {
  const saved = { id: 'col_1', name: 'Demo', updatedAtUnixMs: 9 };

  it('survive a save that finishes after the edit', () => {
    const { collection, request } = setup({ url: 'https://x.test/one' });
    const edited = updateRequest(collection, request.id, (item) => ({
      ...item,
      url: 'https://x.test/two',
    }));
    const merged = applySavedIdentity(edited, collection, saved);
    expect(merged.docId).toBe('col_1');
    expect(flattenRequests(merged)[0].url).toBe('https://x.test/two');
    expect(applySavedIdentity({ ...edited, name: 'New' }, collection, saved).name).toBe('New');
  });

  it('survive a reload, while clean collections take the saved copy', () => {
    const local = { ...setup().collection, docId: 'col_1' };
    const remote = { ...setup().collection, docId: 'col_1' };
    const bases = new Map([['col_1', remote]]);
    expect(reconcileCollections([remote], [local], new Set(['col_1']), bases)[0]).toBe(local);
    expect(reconcileCollections([remote], [local], new Set(), bases)[0]).toBe(remote);
  });
});

describe('credential headers', () => {
  it('tells the engine which custom header carries the API key', () => {
    const { collection, request } = setup({ url: 'https://x.test/' });
    const auth = {
      ...emptyAuth('apikey'),
      apiKeyName: 'X-Acme',
      apiKeyValue: 'k',
      apiKeyInHeader: true,
    };
    const settings = (value: RequestModel) =>
      buildSendDocumentWithContext(collection, value).document.settings;
    expect(settings({ ...request, auth }).credential_headers).toEqual(['X-Acme']);
    expect(settings(request)).not.toHaveProperty('credential_headers');
  });
});

describe('environment and globals storage', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubStorage() {
    const files = new Map<string, string>();
    const secrets = new Map<string, string>();
    const api = {
      get: async (key: string) => secrets.get(key) ?? null,
      set: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
    };
    vi.stubGlobal('window', {
      htk: {
        storage: {
          read: async (key: string) => files.get(key) ?? null,
          write: async (key: string, value: string) => void files.set(key, value),
        },
        secrets: api,
      },
    });
    return { files, secrets, api };
  }
  const secret = (id: string, key: string, value = '') => ({
    id,
    key,
    value,
    secret: true,
    enabled: true,
  });

  it('moves environment values to the new names, even when swapped', async () => {
    const { secrets } = stubStorage();
    const environment = { id: 'e', name: 'E', variables: [secret('1', 'a', 'A'), secret('2', 'b', 'B')] };
    await saveEnvironment(environment);
    const loaded = (await loadEnvironmentData()).environments[0];
    await saveEnvironment({ ...loaded, variables: [secret('1', 'b'), secret('2', 'c')] });
    expect(Object.fromEntries(secrets)).toEqual({
      'api.environment.e.b': 'A',
      'api.environment.e.c': 'B',
    });
  });

  it('keeps a copy of damaged files before saving over them', async () => {
    const { files } = stubStorage();
    const damaged = '{"environments":[{"id":"e1","name":"Prod"';
    files.set('api-environments.json', damaged);
    files.set('api-globals.json', damaged);
    expect((await loadEnvironmentData()).warnings).toHaveLength(2);
    const saved = await saveEnvironment({ id: 'e2', name: 'New', variables: [] });
    expect(saved.ok).toBe(true);
    expect(saved.warnings.join()).toContain('was damaged');
    expect((await saveGlobals({ variables: [] })).ok).toBe(true);
    const copies = [...files].filter(([name]) => name.includes('.damaged-'));
    expect(copies.map(([, text]) => text)).toEqual([damaged, damaged]);
    // Healthy again: no further copies.
    expect((await saveEnvironment({ id: 'e3', name: 'B', variables: [] })).warnings).toEqual([]);
    expect((await loadEnvironmentData()).environments).toHaveLength(2);
  });

  it('refuses to save or delete when the existing file cannot be read', async () => {
    const { files, secrets } = stubStorage();
    const environment = { id: 'e', name: 'E', variables: [secret('1', 'a', 'A')] };
    await saveEnvironment(environment);
    const before = files.get('api-environments.json');
    window.htk.storage.read = async () => {
      throw new Error('EBUSY');
    };
    expect((await saveEnvironment({ id: 'x', name: 'X', variables: [] })).ok).toBe(false);
    expect((await deleteEnvironment(environment)).ok).toBe(false);
    expect((await saveGlobals({ variables: [] })).ok).toBe(false);
    expect(files.get('api-environments.json')).toBe(before);
    expect(secrets.get('api.environment.e.a')).toBe('A');
  });

  it('moves global values to the new name', async () => {
    const { secrets } = stubStorage();
    await saveGlobals({ variables: [secret('1', 'old', 'V')] });
    await saveGlobals({ variables: [secret('1', 'new')] });
    expect(Object.fromEntries(secrets)).toEqual({ 'api.globals.new': 'V' });
  });

  it('keeps the old value and warns when it cannot be moved', async () => {
    const { secrets, api } = stubStorage();
    await saveGlobals({ variables: [secret('1', 'old', 'V')] });
    api.set = async () => {
      throw new Error('locked');
    };
    const result = await saveGlobals({ variables: [secret('1', 'new')] });
    expect(result.warnings).toHaveLength(1);
    expect(secrets.get('api.globals.old')).toBe('V');
  });
});

describe('script variables', () => {
  it('gives later requests in a run the values scripts have stored', () => {
    const snapshot = { ...setup().collection, docId: 'col_1' };
    const live = { ...snapshot, variables: [{ key: 'id', value: '42', enabled: true }] };
    expect(withLiveVariables(snapshot, [live]).variables).toEqual(live.variables);
    expect(withLiveVariables(snapshot, [])).toBe(snapshot);
  });

  it('keeps runtime variables inside their collection and outside runs', () => {
    const runtime = new ScriptRuntimeVariables();
    runtime.apply('a', [{ kind: 'set', key: 'token', value: '1' }]);
    expect(runtime.get('b')).toEqual({});
    const restore = runtime.isolate('a');
    expect(runtime.get('a')).toEqual({});
    runtime.apply('a', [{ kind: 'set', key: 'fromRun', value: '2' }]);
    restore();
    expect(runtime.get('a')).toEqual({ token: '1' });
    runtime.rename('a', 'saved');
    expect(runtime.get('saved')).toEqual({ token: '1' });
  });
});

describe('settings and history', () => {
  it('saves the "attach local cookie jar" setting', () => {
    const { request } = setup();
    const settings = { ...request.settings, attachLocalCookieJar: true };
    expect(reload({ ...request, settings }).settings.attachLocalCookieJar).toBe(true);
  });

  it('never resends the placeholder that history stores for secrets', () => {
    const { request, warnings } = requestFromHistoryDocument(
      JSON.stringify({
        method: 'POST',
        url: 'https://x.test/a?api_key=[redacted]&page=2',
        headers: [
          { name: 'Authorization', value: '[redacted]' },
          { name: 'Accept', value: '*/*' },
        ],
        body: { mode: 'raw', text: '{"password":"[redacted]","user":"u"}' },
      }),
    );
    expect(JSON.stringify(request)).not.toContain('[redacted]');
    expect(request?.headers).toMatchObject([
      { key: 'Authorization', value: '', enabled: false },
      { key: 'Accept', value: '*/*', enabled: true },
    ]);
    expect(request?.body.text).toBe('{"password":"","user":"u"}');
    expect(warnings).toHaveLength(1);
  });
});
