import { useCallback, useRef, useState } from 'react';

export interface BlobEntry {
  base64?: string;
  loading?: boolean;
  error?: string;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

const MAX_CACHE_ENTRIES = 200;

/** Lazy, cached blob fetches through window.htk.capture.blob. */
export function useBlobCache() {
  const [cache, setCache] = useState<Record<string, BlobEntry>>({});
  const cacheRef = useRef(cache);
  cacheRef.current = cache;

  const put = useCallback((blobId: string, entry: BlobEntry) => {
    setCache((current) => {
      const next: Record<string, BlobEntry> = { ...current, [blobId]: entry };
      const keys = Object.keys(next);
      if (keys.length > MAX_CACHE_ENTRIES) {
        for (const key of keys.slice(0, keys.length - MAX_CACHE_ENTRIES)) {
          delete next[key];
        }
      }
      cacheRef.current = next;
      return next;
    });
  }, []);

  const loadBlob = useCallback(
    (blobId: string | null | undefined, force = false) => {
      if (!blobId) return;
      const existing = cacheRef.current[blobId];
      if (!force && existing && (existing.loading || existing.base64 !== undefined)) return;
      put(blobId, { loading: true });
      void window.htk.capture
        .blob(blobId)
        .then(({ base64 }) => {
          put(blobId, { base64 });
        })
        .catch((err: unknown) => {
          put(blobId, { error: describe(err) });
        });
    },
    [put],
  );

  const fetchBlobBase64 = useCallback(
    async (blobId: string): Promise<string> => {
      const existing = cacheRef.current[blobId];
      if (existing?.base64 !== undefined) return existing.base64;
      try {
        const { base64 } = await window.htk.capture.blob(blobId);
        put(blobId, { base64 });
        return base64;
      } catch (err) {
        put(blobId, { error: describe(err) });
        throw err;
      }
    },
    [put],
  );

  const fetchBlobText = useCallback(
    async (blobId: string): Promise<string> => {
      const base64 = await fetchBlobBase64(blobId);
      if (!base64) return '';
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    },
    [fetchBlobBase64],
  );

  const entryFor = useCallback(
    (blobId: string | null | undefined): BlobEntry | undefined =>
      blobId ? cacheRef.current[blobId] : undefined,
    [],
  );

  return { cache, loadBlob, fetchBlobBase64, fetchBlobText, entryFor };
}

export type BlobCache = ReturnType<typeof useBlobCache>;
