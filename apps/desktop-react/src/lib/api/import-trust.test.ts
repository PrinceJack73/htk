import { describe, expect, it } from 'vitest';
import { collectionToDocument, parseCollection } from '../api-model';
import { MemoryStorage } from '../stores';
import { importBrunoRequest } from './importers/bruno';
import { importPostmanCollection } from './importers/postman';
import { importRequestly } from './importers/requestly';
import {
  API_IMPORT_PREFERENCES_FILE,
  loadApiImportPreferences,
  saveApiImportPreferences,
} from './import-preferences';
import {
  COLLECTION_SCRIPTS_UNTRUSTED_KEY,
  applyImportedCollectionScriptTrust,
  collectionScriptsUntrusted,
} from './scripts';

function roundTrip(collection: Parameters<typeof collectionToDocument>[0]) {
  return parseCollection(collectionToDocument(collection));
}

describe('imported collection script trust flows', () => {
  const postmanDocument = JSON.stringify({
    info: { name: 'Postman Scripted', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    event: [
      {
        listen: 'prerequest',
        script: { exec: ['console.log("collection pre");'] },
      },
    ],
    item: [
      {
        name: 'Request',
        request: { method: 'GET', url: 'https://api.test/postman' },
        event: [
          {
            listen: 'test',
            script: { exec: ['console.log("request post");'] },
          },
        ],
      },
    ],
  });

  const requestlyDocument = JSON.stringify({
    meta: { version: '1.1.0' },
    records: [
      {
        id: 'c1',
        type: 'collection',
        name: 'Requestly Scripted',
        data: { scripts: { preRequest: 'console.log("collection pre");' } },
      },
      {
        id: 'r1',
        type: 'api',
        parentId: 'c1',
        name: 'Request',
        data: {
          type: 'http',
          request: { url: 'https://api.test/requestly', method: 'GET' },
          scripts: { postResponse: 'console.log("request post");' },
        },
      },
    ],
  });

  const brunoDocument = `meta {
  name: Bruno Scripted
}

get {
  url: https://api.test/bruno
}

script:pre-request {
  console.log("bruno pre");
}
`;

  const openCollectionDocument = `info:
  name: OpenCollection Scripted
  type: http
http:
  method: GET
  url: https://api.test/opencollection
runtime:
  scripts:
    - type: after-response
      code: |-
        console.log("opencollection post");
`;

  it('keeps scripts untrusted by default for all script-bearing import formats and persists that state', () => {
    const postman = importPostmanCollection(postmanDocument);
    expect(postman.collection.scripts.preRequest).toContain('collection pre');
    expect(collectionScriptsUntrusted(postman.collection)).toBe(true);
    expect(postman.collection.raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY]).toBe(true);
    expect(collectionScriptsUntrusted(roundTrip(postman.collection))).toBe(true);

    const requestly = importRequestly(requestlyDocument);
    expect(collectionScriptsUntrusted(requestly.collections[0])).toBe(true);
    expect(collectionScriptsUntrusted(roundTrip(requestly.collections[0]))).toBe(true);

    const bruno = importBrunoRequest(brunoDocument);
    expect(bruno.collection.items[0].kind === 'request' && bruno.collection.items[0].scripts.preRequest).toContain('bruno pre');
    expect(collectionScriptsUntrusted(bruno.collection)).toBe(true);
    expect(collectionScriptsUntrusted(roundTrip(bruno.collection))).toBe(true);

    const openCollection = importBrunoRequest(openCollectionDocument);
    expect(collectionScriptsUntrusted(openCollection.collection)).toBe(true);
    expect(collectionScriptsUntrusted(roundTrip(openCollection.collection))).toBe(true);
  });

  it('stores explicit import consent on the collection so reloads do not re-prompt', () => {
    const postman = importPostmanCollection(postmanDocument, { trustScripts: true });
    expect(collectionScriptsUntrusted(postman.collection)).toBe(false);
    expect(postman.collection.raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY]).toBeUndefined();
    expect(collectionScriptsUntrusted(roundTrip(postman.collection))).toBe(false);

    const requestly = importRequestly(requestlyDocument, { trustScripts: true });
    expect(collectionScriptsUntrusted(requestly.collections[0])).toBe(false);
    expect(collectionScriptsUntrusted(roundTrip(requestly.collections[0]))).toBe(false);

    const bruno = importBrunoRequest(brunoDocument, { trustScripts: true });
    expect(collectionScriptsUntrusted(bruno.collection)).toBe(false);

    const openCollection = importBrunoRequest(openCollectionDocument, { trustScripts: true });
    expect(collectionScriptsUntrusted(openCollection.collection)).toBe(false);

    // Enabling later from the Scripts tab removes the persisted untrusted flag.
    const later = applyImportedCollectionScriptTrust(
      importPostmanCollection(postmanDocument).collection,
      true,
    );
    expect(collectionScriptsUntrusted(later)).toBe(false);
    expect(collectionScriptsUntrusted(roundTrip(later))).toBe(false);
    expect(later.raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY]).toBeUndefined();
  });

  it('does not mark collections without scripts as untrusted', () => {
    const collection = parseCollection({
      id: 'col_empty',
      name: 'Empty',
      updatedAtUnixMs: 1,
      document: JSON.stringify({ version: 3, id: 'col_empty', name: 'Empty', items: [] }),
    });
    const result = applyImportedCollectionScriptTrust(collection, false);
    expect(collectionScriptsUntrusted(result)).toBe(false);
    expect(result.raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY]).toBeUndefined();
  });
});

describe('import preference persistence', () => {
  it('defaults to off and remembers explicit consent', async () => {
    const storage = new MemoryStorage();
    expect(await loadApiImportPreferences(storage)).toEqual({
      trustImportedScripts: false,
    });
    const saved = await saveApiImportPreferences({ trustImportedScripts: true }, storage);
    expect(saved).toEqual({ trustImportedScripts: true });
    expect(await loadApiImportPreferences(storage)).toEqual({
      trustImportedScripts: true,
    });
    expect(await storage.snapshot()[API_IMPORT_PREFERENCES_FILE]).toContain(
      '"trustImportedScripts": true',
    );
    await saveApiImportPreferences({ trustImportedScripts: false }, storage);
    expect(await loadApiImportPreferences(storage)).toEqual({
      trustImportedScripts: false,
    });
  });

  it('handles missing or malformed preference files safely', async () => {
    const malformed = new MemoryStorage({ [API_IMPORT_PREFERENCES_FILE]: '{bad json' });
    expect(await loadApiImportPreferences(malformed)).toEqual({
      trustImportedScripts: false,
    });
  });
});
