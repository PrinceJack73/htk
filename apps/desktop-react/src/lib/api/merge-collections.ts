import {
  collectionKey,
  flattenFolders,
  flattenRequests,
  requestToRaw,
  type ApiItemModel,
  type CollectionModel,
  type RequestModel,
} from '../api-model';

const sameRequest = (left: RequestModel, right: RequestModel) =>
  left === right || JSON.stringify(requestToRaw(left)) === JSON.stringify(requestToRaw(right));

function itemIds(collection: CollectionModel): Set<string> {
  return new Set([
    ...flattenRequests(collection).map((request) => request.id),
    ...flattenFolders(collection).map(({ folder }) => folder.id),
  ]);
}

/**
 * Bring changes saved by another program (an AI tool using `htk mcp`) into
 * `local`, which has unsaved edits. `base` is the version both started from.
 *
 * New requests, folders and variables are added. A request changed only on the
 * other side takes that version; one also edited here keeps the local edit.
 * Nothing is removed, and anything deleted here stays deleted.
 */
export function mergeCollections(
  base: CollectionModel,
  local: CollectionModel,
  remote: CollectionModel,
): CollectionModel {
  const baseRequests = new Map(flattenRequests(base).map((request) => [request.id, request]));
  const remoteRequests = new Map(flattenRequests(remote).map((request) => [request.id, request]));
  const known = new Set([...itemIds(base), ...itemIds(local)]);
  const localIds = itemIds(local);

  /** Items of a remote folder that are new here; nested ones keep their folder. */
  const added = (items: ApiItemModel[]): ApiItemModel[] =>
    items.flatMap((item): ApiItemModel[] => {
      if (item.kind === 'request') return known.has(item.id) ? [] : [item];
      // Folders that exist here collect their own additions below.
      if (localIds.has(item.id)) return [];
      const children = added(item.items);
      // A folder deleted here is only brought back to hold something new.
      return known.has(item.id) && !children.length ? [] : [{ ...item, items: children }];
    });
  const remoteFolders = new Map(
    flattenFolders(remote).map(({ folder }) => [folder.id, folder] as const),
  );
  const merge = (items: ApiItemModel[]): ApiItemModel[] =>
    items.map((item) => {
      if (item.kind === 'folder') {
        const other = remoteFolders.get(item.id);
        return { ...item, items: [...merge(item.items), ...(other ? added(other.items) : [])] };
      }
      const before = baseRequests.get(item.id);
      const other = remoteRequests.get(item.id);
      return before && other && sameRequest(item, before) ? other : item;
    });

  const variables = local.variables.map((variable) => {
    const before = base.variables.find((row) => row.key === variable.key);
    const other = remote.variables.find((row) => row.key === variable.key);
    const untouched = before && JSON.stringify(before) === JSON.stringify(variable);
    return untouched && other ? other : variable;
  });
  const knownVariables = new Set([...base.variables, ...local.variables].map((row) => row.key));
  return {
    ...local,
    updatedAtUnixMs: remote.updatedAtUnixMs,
    items: [...merge(local.items), ...added(remote.items)],
    variables: [...variables, ...remote.variables.filter((row) => !knownVariables.has(row.key))],
  };
}

/**
 * The collections to show after reading `remote` from disk. `bases` holds each
 * collection as it was last read or saved.
 */
export function reconcileCollections(
  remote: CollectionModel[],
  local: CollectionModel[],
  dirtyKeys: ReadonlySet<string>,
  bases: ReadonlyMap<string, CollectionModel>,
): CollectionModel[] {
  const current = new Map(local.map((collection) => [collectionKey(collection), collection]));
  return remote.map((collection) => {
    const key = collectionKey(collection);
    const mine = current.get(key);
    if (!mine) return collection;
    // This read started before our own save finished.
    if (mine.updatedAtUnixMs > collection.updatedAtUnixMs) return mine;
    if (!dirtyKeys.has(key)) return collection;
    const base = bases.get(key);
    return base && mine.updatedAtUnixMs < collection.updatedAtUnixMs
      ? mergeCollections(base, mine, collection)
      : mine;
  });
}
