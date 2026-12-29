import { describe, expect, it } from 'vitest';
import {
  addFolderToCollection,
  addItemToCollection,
  addRequestToCollection,
  flattenRequests,
  makeNewRequest,
  newCollectionModel,
  removeItemFromCollection,
  updateRequest,
  type CollectionModel,
} from '../api-model';
import { mergeCollections, reconcileCollections } from './merge-collections';

const names = (collection: CollectionModel) =>
  flattenRequests(collection).map((request) => request.name);

function start() {
  const empty = { ...newCollectionModel('Shop'), docId: 'col_1', updatedAtUnixMs: 1 };
  const withFolder = addFolderToCollection(empty, 'Users');
  const first = addRequestToCollection(withFolder.collection, 'List', false, withFolder.folder.id);
  const second = addRequestToCollection(first.collection, 'Health');
  return {
    base: second.collection,
    folder: withFolder.folder,
    list: first.request,
    health: second.request,
  };
}

const rename = (collection: CollectionModel, id: string, url: string) =>
  updateRequest(collection, id, (request) => ({ ...request, url }));

describe('collections changed by another program', () => {
  it('gains new requests without losing unsaved edits', () => {
    const { base, folder, list, health } = start();
    const local = rename(base, health.id, 'http://localhost/mine');
    let remote = addItemToCollection(base, makeNewRequest('Create'), folder.id);
    remote = addRequestToCollection(remote, 'Orders').collection;
    remote = rename(remote, list.id, 'http://localhost/theirs');
    remote = rename(remote, health.id, 'http://localhost/conflict');
    remote = {
      ...remote,
      updatedAtUnixMs: 2,
      variables: [{ key: 'baseUrl', value: 'http://localhost', enabled: true }],
    };

    const merged = mergeCollections(base, local, remote);
    expect(names(merged).sort()).toEqual(['Create', 'Health', 'List', 'Orders']);
    const url = (id: string) => flattenRequests(merged).find((item) => item.id === id)?.url;
    expect(url(list.id)).toBe('http://localhost/theirs');
    expect(url(health.id)).toBe('http://localhost/mine');
    const users = merged.items.find((item) => item.kind === 'folder');
    expect(users?.kind === 'folder' && users.items.map((item) => item.name)).toEqual([
      'List',
      'Create',
    ]);
    expect(merged.variables.map((row) => row.key)).toEqual(['baseUrl']);
    expect(merged.updatedAtUnixMs).toBe(2);
    // Merging the same version again changes nothing.
    expect(names(mergeCollections(remote, merged, remote))).toEqual(names(merged));
  });

  it('keeps requests deleted here deleted', () => {
    const { base, health } = start();
    const local = removeItemFromCollection(base, health.id);
    const remote = addRequestToCollection(base, 'Orders').collection;
    const localModel = 'collection' in local ? (local.collection as CollectionModel) : local;
    expect(names(mergeCollections(base, localModel as CollectionModel, remote))).toEqual([
      'List',
      'Orders',
    ]);
  });

  it('never replaces a newer save with an older read', () => {
    const { base, health } = start();
    const saved = { ...rename(base, health.id, 'http://localhost/new'), updatedAtUnixMs: 5 };
    const pick = (mine: CollectionModel, stored: CollectionModel, dirty: string[]) =>
      reconcileCollections([stored], [mine], new Set(dirty), new Map([['col_1', base]]))[0];
    expect(pick(saved, base, [])).toBe(saved);
    const newer = { ...base, updatedAtUnixMs: 6 };
    expect(pick(saved, newer, [])).toBe(newer);
    expect(pick(base, base, ['col_1'])).toBe(base);
  });
});
