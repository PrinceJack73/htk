import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ApiHistoryEntry,
  ApiSendResponse,
} from '@shared/contract';
import {
  addRequestToCollection,
  buildSendDocument,
  collectionToDocument,
  findRequest,
  flattenRequests,
  newCollectionModel,
  parseCollection,
  updateRequest,
  type CollectionModel,
  type RequestModel,
} from './api-model';

function describe(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  return String(error);
}

export function collectionKey(collection: CollectionModel): string {
  return collection.docId || String(collection.raw.id ?? collection.name);
}

export type BuilderTab = 'params' | 'headers' | 'body' | 'auth';

export function useApiWorkspace(connected: boolean) {
  const [collections, setCollections] = useState<CollectionModel[]>([]);
  const [selectedCollectionKey, setSelectedCollectionKey] = useState<string | null>(null);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [history, setHistory] = useState<ApiHistoryEntry[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [builderTab, setBuilderTab] = useState<BuilderTab>('params');
  const [response, setResponse] = useState<ApiSendResponse | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const loadedRef = useRef(false);

  const selectedCollection =
    collections.find((collection) => collectionKey(collection) === selectedCollectionKey) ??
    collections[0] ??
    undefined;
  const selectedRequest = findRequest(selectedCollection, selectedRequestId);
  const selectedKey = selectedCollection ? collectionKey(selectedCollection) : null;

  const loadHistory = useCallback(async () => {
    try {
      const page = await window.htk.api.listHistory(0, 100);
      setHistory(page.entries);
      setHistoryTotal(page.total);
    } catch (err) {
      setError(describe(err));
    }
  }, []);

  const loadCollections = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const docs = await window.htk.api.listCollections();
      const parsed = docs.map(parseCollection);
      setCollections(parsed);
      if (!loadedRef.current) {
        loadedRef.current = true;
        const first = parsed[0];
        if (first) {
          const key = collectionKey(first);
          setSelectedCollectionKey((current) => current ?? key);
          setExpanded((current) => {
            if (current.size > 0) return current;
            return new Set([key]);
          });
          const requests = flattenRequests(first);
          if (requests.length > 0) {
            setSelectedRequestId((current) => current ?? requests[0].id);
          }
        }
      } else {
        setSelectedCollectionKey((current) => {
          if (current && parsed.some((collection) => collectionKey(collection) === current)) {
            return current;
          }
          const first = parsed[0];
          return first ? collectionKey(first) : null;
        });
      }
      void loadHistory();
    } catch (err) {
      setError(describe(err));
    } finally {
      setLoading(false);
    }
  }, [loadHistory]);

  useEffect(() => {
    if (!connected) return;
    void loadCollections();
  }, [connected, loadCollections]);

  const selectCollection = useCallback(
    (key: string) => {
      setSelectedCollectionKey(key);
      const collection = collections.find((item) => collectionKey(item) === key);
      const requests = collection ? flattenRequests(collection) : [];
      setSelectedRequestId((current) => {
        if (current && requests.some((request) => request.id === current)) {
          return current;
        }
        return requests[0]?.id ?? null;
      });
      setResponse(null);
      setSendError(null);
    },
    [collections],
  );

  const selectRequest = useCallback(
    (key: string, requestId: string) => {
      setSelectedCollectionKey(key);
      setSelectedRequestId(requestId);
      setResponse(null);
      setSendError(null);
      setBuilderTab('params');
    },
    [],
  );

  const toggleExpanded = useCallback((id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const updateSelectedRequest = useCallback(
    (updater: (request: RequestModel) => RequestModel) => {
      if (!selectedCollection || !selectedRequestId) return;
      const key = collectionKey(selectedCollection);
      setCollections((current) =>
        current.map((collection) =>
          collectionKey(collection) === key
            ? updateRequest(collection, selectedRequestId, updater)
            : collection,
        ),
      );
      setDirty((current) => new Set(current).add(key));
    },
    [selectedCollection, selectedRequestId],
  );

  const newCollection = useCallback(() => {
    const collection = newCollectionModel();
    const key = collectionKey(collection);
    setCollections((current) => [...current, collection]);
    setSelectedCollectionKey(key);
    setSelectedRequestId(null);
    setExpanded((current) => new Set(current).add(key));
    setDirty((current) => new Set(current).add(key));
    setResponse(null);
    setSendError(null);
  }, []);

  const newRequest = useCallback((graphql = false) => {
    let target = selectedCollection;
    let list = collections;
    if (!target) {
      target = newCollectionModel();
      list = [...collections, target];
    }
    const { collection: updated, request } = addRequestToCollection(
      target,
      graphql ? 'GraphQL request' : 'New request',
      graphql,
    );
    const key = collectionKey(updated);
    const nextCollections = list.map((collection) =>
      collection === target ? updated : collection,
    );
    setCollections(nextCollections);
    setSelectedCollectionKey(key);
    setSelectedRequestId(request.id);
    setExpanded((current) => new Set(current).add(key));
    setDirty((current) => new Set(current).add(key));
    setBuilderTab('params');
    setResponse(null);
    setSendError(null);
  }, [collections, selectedCollection]);

  const saveSelectedCollection = useCallback(async () => {
    if (!selectedCollection) return;
    setError(null);
    try {
      const oldKey = collectionKey(selectedCollection);
      const document = collectionToDocument(selectedCollection);
      const saved = await window.htk.api.saveCollection(document);
      const nextCollection: CollectionModel = {
        ...selectedCollection,
        docId: saved.id,
        name: saved.name || selectedCollection.name,
        updatedAtUnixMs: saved.updatedAtUnixMs,
        raw: { ...selectedCollection.raw, id: saved.id },
      };
      const nextKey = collectionKey(nextCollection);
      setCollections((current) =>
        current.map((collection) =>
          collectionKey(collection) === oldKey ? nextCollection : collection,
        ),
      );
      setSelectedCollectionKey(nextKey);
      setExpanded((current) => {
        if (!current.has(oldKey)) return current;
        const next = new Set(current);
        next.delete(oldKey);
        next.add(nextKey);
        return next;
      });
      setDirty((current) => {
        const next = new Set(current);
        next.delete(oldKey);
        return next;
      });
      setNotice(`Saved ${nextCollection.name}`);
    } catch (err) {
      setError(describe(err));
    }
  }, [selectedCollection]);

  const send = useCallback(async () => {
    if (!selectedCollection || !selectedRequest || sending) return;
    setSending(true);
    setSendError(null);
    setResponse(null);
    setNotice(null);
    try {
      const document = buildSendDocument(selectedCollection, selectedRequest);
      const result = await window.htk.api.sendRequest(JSON.stringify(document));
      setResponse(result);
      void loadHistory();
    } catch (err) {
      setSendError(describe(err));
    } finally {
      setSending(false);
    }
  }, [loadHistory, selectedCollection, selectedRequest, sending]);

  return {
    collections,
    selectedCollection,
    selectedCollectionKey: selectedKey,
    selectedRequest,
    selectedRequestId,
    expanded,
    dirty,
    loading,
    error,
    notice,
    history,
    historyTotal,
    builderTab,
    response,
    sending,
    sendError,
    selectCollection,
    selectRequest,
    toggleExpanded,
    updateSelectedRequest,
    newCollection,
    newRequest,
    saveSelectedCollection,
    send,
    setBuilderTab,
    setNotice,
    setResponse,
    setSendError,
    loadHistory,
    reload: loadCollections,
    setError,
  };
}

export type ApiWorkspace = ReturnType<typeof useApiWorkspace>;
