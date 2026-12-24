import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Eye, Pencil } from 'lucide-react';
import type { ExchangeRow } from '@shared/contract';
import { BodyViewer } from '@/components/htk/BodyViewer';
import { CodeEditor } from '@/components/htk/CodeEditor';
import { bytesToBase64, bytesToText, bodyLanguage, isProbablyText, utf8ToBytes } from '@/lib/body-content';
import type { ProtoSchema } from '@/lib/capture-proto';
import { decodeBase64, formatBytes, headerValue } from '@/lib/format';
import { ActionButton, EmptyState, InlineError, Segmented } from './ui';
import { ReplayBar, type ReplayOverrides } from './ReplayBar';
import type { BlobCache } from './useBlobCache';
import { cn } from '@/lib/utils';

type Side = 'request' | 'response';
type Mode = 'view' | 'edit';

export function BodyTab({
  row,
  blobCache,
  replayBusy,
  replayStatus,
  onReplay,
  protoSchema,
  protoMessage,
}: {
  row: ExchangeRow;
  blobCache: BlobCache;
  replayBusy: boolean;
  replayStatus: string | null;
  onReplay: (overrides: ReplayOverrides) => Promise<void>;
  protoSchema: ProtoSchema | null;
  protoMessage: string;
}) {
  const [side, setSide] = useState<Side>('response');
  const [mode, setMode] = useState<Mode>('view');
  const [editedText, setEditedText] = useState('');
  const baselineRef = useRef<string | null>(null);
  const editBlobRef = useRef<string | null>(null);

  useEffect(() => {
    setSide('response');
    setMode('view');
    setEditedText('');
    baselineRef.current = null;
    editBlobRef.current = null;
  }, [row.id]);

  const requestBlob = row.requestBody;
  const responseBlob = row.responseBody;
  const blobRef = side === 'response' ? responseBlob : requestBlob;
  const entry = blobCache.entryFor(blobRef?.blobId);
  const base64 = entry?.base64 ?? null;
  const loading = Boolean(blobRef && (!entry || entry.loading));
  const error = entry?.error ?? null;

  // Response bodies are fetched lazily when the Body tab is showing that side.
  useEffect(() => {
    if (side === 'response' && responseBlob?.blobId) blobCache.loadBlob(responseBlob.blobId);
  }, [side, responseBlob?.blobId, blobCache]);

  // Request bodies are only fetched once the user asks for the request side.
  useEffect(() => {
    if (side === 'request' && requestBlob?.blobId) blobCache.loadBlob(requestBlob.blobId);
  }, [side, requestBlob?.blobId, blobCache]);

  const responseContentType = headerValue(row.responseHeaders, 'content-type');
  const requestContentType = headerValue(row.requestHeaders, 'content-type');
  const responseEncoding = headerValue(row.responseHeaders, 'grpc-encoding');
  const requestEncoding = headerValue(row.requestHeaders, 'grpc-encoding');
  const contentType = side === 'response' ? responseContentType : requestContentType;
  const contentEncoding = side === 'response' ? responseEncoding : requestEncoding;

  const decodedBytes = useMemo(() => (base64 ? decodeBase64(base64) : null), [base64]);
  const editBinary = decodedBytes ? !isProbablyText(decodedBytes) : false;

  useEffect(() => {
    if (mode !== 'edit' || side !== 'response') return;
    const blobId = responseBlob?.blobId ?? null;
    if (!blobId || !base64) return;
    if (editBlobRef.current === blobId) return;
    editBlobRef.current = blobId;
    const text = bytesToText(decodeBase64(base64));
    baselineRef.current = text;
    setEditedText(text);
  }, [mode, side, base64, responseBlob?.blobId]);

  const editChanged =
    mode === 'edit' &&
    baselineRef.current !== null &&
    editedText !== baselineRef.current;
  const canOverrideBody =
    editChanged &&
    baselineRef.current !== null &&
    (editedText.length > 0 || baselineRef.current.length === 0);

  const replay = async () => {
    if (canOverrideBody) {
      await onReplay({ bodyBase64: bytesToBase64(utf8ToBytes(editedText)) });
    } else {
      await onReplay({});
    }
  };

  const retry = () => {
    if (blobRef?.blobId) blobCache.loadBlob(blobRef.blobId, true);
  };

  const selectSide = (next: Side) => {
    setSide(next);
    if (next === 'request') setMode('view');
  };

  const sideSizes: Record<Side, string> = {
    response: row.responseBody ? formatBytes(row.responseBodyBytes) : '',
    request: row.requestBody ? formatBytes(row.requestBodyBytes) : '',
  };

  const renderBody = () => {
    if (side === 'request' && !requestBlob) {
      const method = row.method.toUpperCase();
      const bodyless = method === 'GET' || method === 'HEAD';
      return (
        <EmptyState
          title={bodyless ? `${method} has no request body` : 'No request body captured'}
          detail={
            bodyless
              ? `${method} requests normally have no body. If a body was sent, it was not stored (over the configured capture limit).`
              : 'Requests without a body, or bodies over the configured capture limit, are not stored.'
          }
        />
      );
    }
    if (side === 'response' && !responseBlob) {
      return (
        <EmptyState
          title="No response body captured"
          detail="Empty responses, or bodies over the configured capture limit, are not stored."
        />
      );
    }
    if (error) {
      return (
        <div className="space-y-2 p-3">
          <InlineError>Could not load body: {error}</InlineError>
          <ActionButton kind="outline" onClick={retry}>
            Retry
          </ActionButton>
        </div>
      );
    }
    if (side === 'response' && mode === 'edit') {
      if (loading && !base64) {
        return (
          <div className="flex h-full items-center justify-center font-mono text-[12px] text-[var(--htk-text-tertiary)]">
            Loading body…
          </div>
        );
      }
      if (!base64) {
        return <EmptyState title="No response body to edit" detail="" />;
      }
      return (
        <div className="flex h-full min-h-0 flex-col">
          {editBinary ? (
            <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5 font-mono text-[10px] text-[var(--htk-warn)]">
              This response looks binary; text edits are disabled. Replay resends the captured bytes.
            </div>
          ) : null}
          <div className="min-h-0 flex-1">
            <CodeEditor
              key={`${row.id}-${responseBlob?.blobId ?? 'body'}`}
              value={editedText}
              language={bodyLanguage(responseContentType, editedText)}
              onChange={setEditedText}
              readOnly={editBinary}
              ariaLabel="Response body editor"
              className="h-full"
            />
          </div>
        </div>
      );
    }
    return (
      <BodyViewer
        key={`${row.id}-${side}-${blobRef?.blobId ?? 'none'}`}
        base64={base64}
        loading={loading}
        error={null}
        emptyLabel={side === 'response' ? 'No response body captured' : 'No request body captured'}
        contentType={contentType}
        contentEncoding={contentEncoding}
        jsonTree
        protoSchema={protoSchema}
        protoMessage={protoMessage}
        onSave={async (bodyBase64Value, name) => {
          await window.htk.dialogs.saveFile(
            `${row.method.toLowerCase()}-${side}-${name}`,
            bodyBase64Value,
          );
        }}
      />
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ReplayBar
        busy={replayBusy}
        status={replayStatus}
        label={canOverrideBody ? 'Replay with edits' : 'Replay'}
        onReplay={() => void replay()}
        hint={
          side === 'response' && mode === 'edit'
            ? editBinary
              ? 'binary (read-only)'
              : editChanged
                ? 'edited'
                : 'edit mode'
            : null
        }
      />
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <Segmented<Side>
          value={side}
          onChange={selectSide}
          options={[
            {
              value: 'request',
              label: `Request${sideSizes.request ? ` ${sideSizes.request}` : ''}`,
              icon: <ArrowUpRight size={11} />,
            },
            {
              value: 'response',
              label: `Response${sideSizes.response ? ` ${sideSizes.response}` : ''}`,
              icon: <ArrowDownLeft size={11} />,
            },
          ]}
        />
        {side === 'response' ? (
          <div className="ml-auto flex items-center gap-1.5">
            {editChanged && !editBinary ? (
              <ActionButton
                kind="quiet"
                onClick={() => {
                  if (baselineRef.current !== null) setEditedText(baselineRef.current);
                }}
              >
                Restore
              </ActionButton>
            ) : null}
            <Segmented<Mode>
              value={mode}
              onChange={setMode}
              options={[
                { value: 'view', label: 'View', icon: <Eye size={11} /> },
                { value: 'edit', label: 'Edit', icon: <Pencil size={11} /> },
              ]}
            />
          </div>
        ) : null}
      </div>
      <div className={cn('min-h-0 flex-1', side === 'response' && mode === 'edit' ? 'flex flex-col' : '')}>
        {renderBody()}
      </div>
    </div>
  );
}
