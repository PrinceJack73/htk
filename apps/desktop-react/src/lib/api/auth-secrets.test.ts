import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addRequestToCollection,
  collectionToDocument,
  emptyAuth,
  newCollectionModel,
  parseCollection,
  updateRequest,
} from '../api-model';
import { protectAuthSecrets, restoreAuthSecrets } from './auth-secrets';
import { applyRequestPlugins, applyResponsePlugins, loadRequestPlugins } from './request-plugins';

const store = new Map<string, string>();
let failReads = false;

beforeEach(() => {
  store.clear();
  failReads = false;
  vi.stubGlobal('window', {
    htk: {
      secrets: {
        get: async (name: string) => {
          if (failReads) throw new Error('locked');
          return store.get(name) ?? null;
        },
        set: async (name: string, value: string) => void store.set(name, value),
        delete: async (name: string) => void store.delete(name),
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

function document() {
  const added = addRequestToCollection(newCollectionModel('Demo'), 'Request');
  const collection = updateRequest(added.collection, added.request.id, (request) => ({
    ...request,
    auth: { ...emptyAuth('basic'), username: 'joe', password: 'hunter2', token: '{{myToken}}' },
  }));
  return collectionToDocument({
    ...collection,
    auth: {
      ...emptyAuth('oauth2'),
      oauthClientSecret: 'client-secret-1',
      oauthCustomTokenParams: [{ key: 'assertion', value: 'custom-1', enabled: true }],
    },
  }).document;
}

const strip = (text: string) => {
  const raw = JSON.parse(text) as Record<string, unknown>;
  delete raw.auth_secrets_id;
  return raw;
};

describe('auth values stay out of collection files', () => {
  it('writes placeholders, keeps variables, and restores every value', async () => {
    const original = document();
    const saved = await protectAuthSecrets(original);
    await saved.finish();
    for (const value of ['hunter2', 'client-secret-1', 'custom-1']) {
      expect(saved.document).not.toContain(value);
    }
    expect(saved.document).toContain('{{myToken}}');
    expect(saved.document).toContain('"joe"');
    const warnings: string[] = [];
    const restored = await restoreAuthSecrets(saved.document, 'Demo', warnings);
    expect(strip(restored)).toEqual(strip(original));
    expect(warnings).toEqual([]);
    // Saving again reuses the same names, so HTK_SECRET_* settings keep working.
    expect((await protectAuthSecrets(restored)).document).toBe(saved.document);
  });

  it('restores values after another app drops the unknown reference field', async () => {
    const original = document();
    const saved = await protectAuthSecrets(original);
    const restored = await restoreAuthSecrets(JSON.stringify(strip(saved.document)), 'Demo', []);
    expect(strip(restored)).toEqual(strip(original));
    expect(JSON.parse(restored).auth_secrets_id).toBe(saved.ref);
  });

  it('never loses values that could not be read', async () => {
    const original = document();
    const saved = await protectAuthSecrets(original);
    await saved.finish();
    failReads = true;
    const warnings: string[] = [];
    const unread = await restoreAuthSecrets(saved.document, 'Demo', warnings);
    expect(warnings[0]).toContain('could not be read');
    const again = await protectAuthSecrets(unread);
    await again.finish();
    failReads = false;
    expect(strip(await restoreAuthSecrets(again.document, 'Demo', []))).toEqual(strip(original));
  });

  it('drops removed values only once the save finished', async () => {
    const saved = await protectAuthSecrets(document());
    await saved.finish();
    const raw = JSON.parse(await restoreAuthSecrets(saved.document, 'Demo', []));
    raw.items = [];
    const smaller = await protectAuthSecrets(JSON.stringify(raw));
    expect([...store.values()].join()).toContain('hunter2');
    await smaller.finish();
    expect([...store.values()].join()).not.toContain('hunter2');
    expect(store.size).toBe(1);
  });

  it('stores nothing for a collection without auth values', async () => {
    const plain = collectionToDocument(newCollectionModel('Plain')).document;
    const saved = await protectAuthSecrets(plain);
    await saved.finish();
    expect(store.size).toBe(0);
    expect(parseCollection({ id: 'x', name: 'Plain', document: saved.document, updatedAtUnixMs: 0 }).name).toBe('Plain');
  });
});

describe('request plugins', () => {
  it('runs only enabled plugins the request selected, and skips failed responses', async () => {
    const plugin = (id: string, enabled: boolean) => ({
      id, name: id, description: '', enabled, hooks: ['request', 'response'], source: 'return {}',
    });
    (window.htk as unknown as Record<string, unknown>).storage = {
      read: async () => JSON.stringify([plugin('a', true), plugin('b', false), plugin('c', true)]),
    };
    const picked = await loadRequestPlugins({ requestPluginIds: ['a', 'b'], responsePluginIds: ['b'] });
    expect(picked.request.map((item) => item.id)).toEqual(['a']);
    expect(picked.response).toEqual([]);
    const doc = { method: 'GET' };
    expect(await applyRequestPlugins(doc, [])).toBe(doc);
    const failed = { status: 0, headers: [], bodyBase64: '', error: 'refused' };
    expect(await applyResponsePlugins(failed, [plugin('c', true)])).toBe(failed);
  });
});
