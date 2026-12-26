import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDownToLine,
  MessageSquarePlus,
  Play,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import type { WebSocketFrameRow, WsFramePageResult } from '@shared/contract';
import { bytesToText, hexDump, prettyJsonText } from '@/lib/body-content';
import { decodeBase64, formatBytes, formatTime } from '@/lib/format';
import {
  mqttFrameDirectionLabel,
  mqttFrameInfo,
  mqttFrameMatchesSearch,
  mqttFramePreview,
} from '@/lib/capture-mqtt';
import {
  MAX_COMPOSER_FRAGMENTS,
  MAX_CONTROL_PAYLOAD_BYTES,
  bytesToBase64Local,
  decodeBase64Payload,
  frameDirectionLabel,
  frameMatchesDirection,
  frameMatchesKind,
  frameMatchesSearch,
  frameOpcodeLabel,
  frameOpcodeLongLabel,
  framePreview,
  frameSizeBytes,
  frameSizeLabel,
  splitMessage,
  type FrameDirectionFilter,
  type FrameKindFilter,
} from '@/lib/capture-streams';
import {
  ActionButton,
  EmptyState,
  IconAction,
  InlineError,
  InlineNote,
  SectionLabel,
  Segmented,
  inputClass,
} from './ui';
import type { BlobCache } from './useBlobCache';
import { cn } from '@/lib/utils';
import { Switch } from '@/components/motion/switch';
import { CopyButton } from '@/components/motion/copy-button';

const DISPLAY_CAP = 64 * 1024;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

function FrameDetail({
  frame,
  live,
  mqtt = false,
  blobCache,
  onEditAndSend,
}: {
  frame: WebSocketFrameRow;
  live: boolean;
  mqtt?: boolean;
  blobCache: BlobCache;
  onEditAndSend?: () => void;
}) {
  const [mode, setMode] = useState<'text' | 'json' | 'hex'>('text');
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const isMessageStart = frame.reassembled && frame.messageFirstSequence === frame.sequence;
  const isContinuation = frame.reassembled && !isMessageStart;
  const isTruncated = frame.payloadTruncated || frame.truncated;
  const hasBlob = Boolean(frame.payloadBlobId);
  const entry = blobCache.entryFor(frame.payloadBlobId);

  useEffect(() => {
    setMode('text');
    setSavedPath(null);
    setSaveError(null);
    if (frame.payloadBlobId) blobCache.loadBlob(frame.payloadBlobId);
    // Reset when the selected frame changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame.sequence, frame.payloadBlobId]);

  const previewBytes = useMemo(() => {
    try {
      return decodeBase64(frame.previewBase64);
    } catch {
      return new Uint8Array();
    }
  }, [frame.previewBase64]);

  const payloadBytes = useMemo(() => {
    if (!entry?.base64) return null;
    try {
      return decodeBase64(entry.base64);
    } catch {
      return null;
    }
  }, [entry?.base64]);

  const text = payloadBytes ? bytesToText(payloadBytes) : '';
  const pretty = payloadBytes ? prettyJsonText(text) : null;
  const hex = payloadBytes ? hexDump(payloadBytes, DISPLAY_CAP) : '';
  const mqttInfo = mqtt
    ? mqttFrameInfo(frame, payloadBytes ?? previewBytes)
    : null;

  const currentCopyText = () => {
    if (mode === 'hex') {
      return payloadBytes
        ? Array.from(payloadBytes.subarray(0, DISPLAY_CAP))
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join(' ')
        : '';
    }
    if (mode === 'json') return pretty ?? text;
    return text;
  };

  const save = async () => {
    if (!payloadBytes) return;
    setSaveError(null);
    setSavedPath(null);
    try {
      const ext = mode === 'json' ? 'json' : mode === 'hex' ? 'bin' : 'txt';
      let base64: string;
      if (mode === 'hex') base64 = bytesToBase64Local(payloadBytes);
      else {
        const content = mode === 'json' ? pretty ?? text : text;
        base64 = bytesToBase64Local(new TextEncoder().encode(content));
      }
      const path = await window.htk.dialogs.saveFile(`ws-frame-${frame.sequence}.${ext}`, base64);
      if (path) setSavedPath(path);
    } catch (err) {
      setSaveError(describeError(err));
    }
  };

  const header = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5">
      <span
        className="font-mono text-[11px] font-medium"
        style={{ color: frame.clientToServer ? 'var(--htk-signal)' : 'var(--htk-info)' }}
      >
        {mqtt ? mqttFrameDirectionLabel(frame.clientToServer) : frameDirectionLabel(frame)}
      </span>
      <span className="htk-numeric text-[var(--htk-text-primary)]">
        {mqttInfo ? mqttInfo.label : frameOpcodeLongLabel(frame.opcode)}
      </span>
      <span className="htk-numeric text-[var(--htk-text-secondary)]">{frame.length} B</span>
      {frame.reassembled ? (
        <span className="htk-numeric text-[var(--htk-text-tertiary)]">
          {isMessageStart
            ? `message ${formatBytes(frame.messageBytes > 0 ? frame.messageBytes : frame.length)}`
            : `message #${frame.messageFirstSequence} · ${formatBytes(frame.messageBytes > 0 ? frame.messageBytes : frame.length)}`}
        </span>
      ) : null}
      <span className="htk-numeric text-[var(--htk-text-tertiary)]">{formatTime(frame.timestampMs)}</span>
      {frame.payloadSize > 0 ? (
        <span className="htk-numeric text-[var(--htk-text-tertiary)]">
          payload {formatBytes(frame.payloadSize)}
        </span>
      ) : null}
      {isMessageStart ? <MiniTag label="reassembled" color="var(--htk-info)" /> : null}
      {isContinuation ? <MiniTag label={`fragment #${frame.messageFirstSequence}`} color="var(--htk-info)" /> : null}
      {frame.injected ? <MiniTag label="injected" color="var(--htk-warn)" /> : null}
      {frame.truncated || frame.payloadTruncated ? <MiniTag label="truncated" color="var(--htk-warn)" /> : null}
      <div className="ml-auto flex items-center gap-1.5">
        {live && onEditAndSend && [1, 2, 9, 10].includes(frame.opcode) ? (
          <ActionButton kind="outline" onClick={onEditAndSend}>
            <Play size={11} /> Edit & send
          </ActionButton>
        ) : null}
      </div>
    </div>
  );

  if (!hasBlob) {
    const note = isContinuation
      ? 'Continuation fragment'
      : isTruncated
        ? 'Payload truncated at capture'
        : 'Payload not captured';
    const detail = isContinuation
      ? `This fragment is part of message #${frame.messageFirstSequence}; the complete payload is stored on its first frame.`
      : isTruncated
        ? `Only the first ${previewBytes.length} B were retained; the rest was dropped by the capture budget.`
        : 'The daemon did not store this frame body; the preview below is all that was retained.';
    const previewText =
      frame.opcode === 2
        ? previewBytes.length === 0
          ? 'No preview available'
          : Array.from(previewBytes)
              .map((byte) => byte.toString(16).padStart(2, '0'))
              .join(' ')
        : previewBytes.length === 0
          ? 'No preview available'
          : bytesToText(previewBytes);
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {header}
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <div
            className="mb-1 text-[12px] font-medium"
            style={{ color: isTruncated ? 'var(--htk-warn)' : 'var(--htk-text-secondary)' }}
          >
            {note}
          </div>
          <div className="mb-2 font-mono text-[11px] text-[var(--htk-text-tertiary)]">{detail}</div>
          <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
            {previewText}
          </pre>
        </div>
      </div>
    );
  }

  if (entry?.error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {header}
        <div className="space-y-2 p-3">
          <InlineError>Could not load payload: {entry.error}</InlineError>
          <ActionButton kind="outline" onClick={() => blobCache.loadBlob(frame.payloadBlobId, true)}>
            Retry
          </ActionButton>
        </div>
      </div>
    );
  }

  if (!payloadBytes) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {header}
        <div className="flex flex-1 items-center justify-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
          Loading payload…
        </div>
      </div>
    );
  }

  const content = mode === 'hex' ? hex : mode === 'json' ? pretty ?? '' : text;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5">
        <Segmented
          value={mode}
          onChange={setMode}
          options={[
            { value: 'text', label: 'Text' },
            ...(pretty ? [{ value: 'json' as const, label: 'JSON' }] : []),
            { value: 'hex', label: 'Hex' },
          ]}
        />
        {isTruncated ? (
          <span className="font-mono text-[10px] text-[var(--htk-warn)]">
            Stored {formatBytes(frame.payloadSize > 0 ? frame.payloadSize : payloadBytes.length)} of{' '}
            {formatBytes(isMessageStart ? frame.messageBytes : frame.length)} — capture truncated
          </span>
        ) : null}
        {payloadBytes.length > DISPLAY_CAP ? (
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            Showing first {formatBytes(DISPLAY_CAP)} of {formatBytes(payloadBytes.length)}
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-1.5">
          <CopyButton value={currentCopyText} label="Copy" showLabel />
          <ActionButton kind="quiet" onClick={() => void save()}>
            <ArrowDownToLine size={11} /> Save
          </ActionButton>
        </div>
      </div>
      {savedPath ? (
        <div className="px-3 py-1 font-mono text-[10px] text-[var(--htk-signal)]">Saved to {savedPath}</div>
      ) : null}
      {saveError ? <div className="px-3 py-1 font-mono text-[10px] text-[var(--htk-danger)]">{saveError}</div> : null}
      <div className="min-h-0 flex-1 overflow-auto bg-[var(--htk-canvas)] p-3">
        <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
          {content}
          {mode !== 'hex' && payloadBytes.length > DISPLAY_CAP ? '\n… truncated for display' : ''}
        </pre>
      </div>
    </div>
  );
}

function MiniTag({ label, color }: { label: string; color: string }) {
  return (
    <span
      className="inline-flex h-[16px] shrink-0 items-center rounded-[3px] px-1 font-mono text-[9px] font-medium leading-none"
      style={{
        color,
        backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)`,
        border: `1px solid color-mix(in srgb, ${color} 28%, transparent)`,
      }}
    >
      {label}
    </span>
  );
}

interface ComposerDraft {
  clientToServer: boolean;
  opcode: number;
  payload: Uint8Array;
  payloadBase64: string;
  masked: boolean;
  fragments?: { opcode: number; payloadBase64: string; fin: boolean }[];
}

function FrameComposer({
  live,
  maxPayloadBytes,
  seed,
  blobCache,
  onSend,
  onClose,
}: {
  live: boolean;
  maxPayloadBytes: number;
  seed: WebSocketFrameRow | null;
  blobCache: BlobCache;
  onSend: (draft: ComposerDraft) => Promise<WebSocketFrameRow[]>;
  onClose: () => void;
}) {
  const [clientToServer, setClientToServer] = useState(true);
  const [kind, setKind] = useState<'text' | 'binary' | 'ping' | 'pong'>('text');
  const [payload, setPayload] = useState('');
  const [masked, setMasked] = useState(true);
  const [fragments, setFragments] = useState(false);
  const [fragmentCount, setFragmentCount] = useState('2');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seedSequenceRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);

  const opcode = kind === 'text' ? 1 : kind === 'binary' ? 2 : kind === 'ping' ? 9 : 10;
  const isControl = kind === 'ping' || kind === 'pong';

  useEffect(() => {
    if (!seed || seedSequenceRef.current === seed.sequence) return;
    seedSequenceRef.current = seed.sequence;
    dirtyRef.current = false;
    setClientToServer(seed.clientToServer);
    setMasked(seed.clientToServer);
    setKind(seed.opcode === 2 ? 'binary' : seed.opcode === 9 ? 'ping' : seed.opcode === 10 ? 'pong' : 'text');
    setFragments(false);
    setError(null);
    setSent(false);
    let previewBytes: Uint8Array;
    try {
      previewBytes = decodeBase64(seed.previewBase64);
    } catch {
      previewBytes = new Uint8Array();
    }
    setPayload(seed.opcode === 2 ? bytesToBase64Local(previewBytes) : bytesToText(previewBytes));
    if (seed.payloadBlobId) {
      const expected = seed.payloadBlobId;
      void blobCache
        .fetchBlobBase64(expected)
        .then((base64) => {
          if (seedSequenceRef.current !== seed.sequence || dirtyRef.current) return;
          const bytes = decodeBase64(base64);
          setPayload(seed.opcode === 2 ? base64 : bytesToText(bytes));
        })
        .catch(() => {
          // keep the preview text; the user can still edit and send it
        });
    }
  }, [seed, blobCache]);

  const send = async () => {
    if (sending || !live) return;
    setError(null);
    setSent(false);
    let bytes: Uint8Array;
    if (kind === 'binary') {
      const decoded = decodeBase64Payload(payload);
      if (decoded.bytes === null) {
        setError(decoded.error ?? 'Invalid base64 payload');
        return;
      }
      bytes = decoded.bytes;
    } else {
      bytes = new TextEncoder().encode(payload);
    }
    const limit = maxPayloadBytes > 0 ? maxPayloadBytes : 1024 * 1024;
    if (bytes.length > limit) {
      setError(`Payload is ${bytes.length} B; the limit is ${limit} B`);
      return;
    }
    if (isControl && bytes.length > MAX_CONTROL_PAYLOAD_BYTES) {
      setError(`Control frames carry at most ${MAX_CONTROL_PAYLOAD_BYTES} B`);
      return;
    }
    let fragmentSpecs: { opcode: number; payloadBase64: string; fin: boolean }[] | undefined;
    if (fragments) {
      if (isControl) {
        setError('Control frames cannot be fragmented');
        return;
      }
      const count = Number.parseInt(fragmentCount.trim(), 10);
      if (!Number.isFinite(count) || count < 2 || count > MAX_COMPOSER_FRAGMENTS) {
        setError(`Fragments must be between 2 and ${MAX_COMPOSER_FRAGMENTS} frames`);
        return;
      }
      fragmentSpecs = splitMessage({ opcode, payload: bytes, count });
    }
    const payloadBase64 = bytesToBase64Local(bytes);
    setSending(true);
    try {
      await onSend({
        clientToServer,
        opcode,
        payload: bytes,
        payloadBase64,
        masked,
        fragments: fragmentSpecs,
      });
      setSending(false);
      setSent(true);
    } catch (err) {
      setSending(false);
      setError(describeError(err));
    }
  };

  return (
    <div className="shrink-0 border-t border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      <div className="flex h-8 items-center gap-2 border-b border-[var(--htk-hairline)] px-3">
        <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">Compose frame</span>
        {live ? (
          <span className="font-mono text-[10px] text-[var(--htk-signal)]">live</span>
        ) : (
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            socket closed — sending is disabled
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {sent ? <span className="font-mono text-[10px] text-[var(--htk-signal)]">Sent</span> : null}
          <ActionButton kind="signal" disabled={!live || sending} onClick={() => void send()}>
            <Send size={11} /> {sending ? 'Sending…' : 'Send'}
          </ActionButton>
          <ActionButton kind="quiet" onClick={onClose}>
            Close
          </ActionButton>
        </div>
      </div>
      <div className="space-y-2 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            value={clientToServer ? 'c2s' : 's2c'}
            onChange={(value) => {
              const next = value === 'c2s';
              setClientToServer(next);
              setMasked(next);
            }}
            options={[
              { value: 'c2s', label: 'Client→Server' },
              { value: 's2c', label: 'Server→Client' },
            ]}
          />
          <Segmented
            value={kind}
            onChange={(value) => {
              setKind(value);
              setError(null);
              setSent(false);
            }}
            options={[
              { value: 'text', label: 'Text' },
              { value: 'binary', label: 'Binary (base64)' },
              { value: 'ping', label: 'Ping' },
              { value: 'pong', label: 'Pong' },
            ]}
          />
          <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-[var(--htk-text-secondary)]">
            <Switch
              size="sm"
              checked={masked}
              onCheckedChange={setMasked}
              disabled={!live}
              ariaLabel="Masked"
            />
            masked
          </span>
          <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-[var(--htk-text-secondary)]">
            <Switch
              size="sm"
              checked={fragments}
              onCheckedChange={(checked) => {
                setFragments(checked);
                setError(null);
                setSent(false);
              }}
              disabled={isControl || !live}
              ariaLabel="Fragments"
            />
            Fragments
          </span>
          {fragments ? (
            <label className="inline-flex items-center gap-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              frames
              <input
                value={fragmentCount}
                onChange={(event) => setFragmentCount(event.target.value)}
                inputMode="numeric"
                className={cn(inputClass, 'h-6 w-[54px]')}
              />
            </label>
          ) : null}
        </div>
        <textarea
          value={payload}
          onChange={(event) => {
            dirtyRef.current = true;
            setPayload(event.target.value);
            setError(null);
            setSent(false);
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              void send();
            }
            if (event.key === 'Escape') onClose();
          }}
          placeholder={kind === 'binary' ? 'Base64 payload' : 'Frame payload'}
          spellCheck={false}
          className="h-[62px] w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 font-mono text-[11px] leading-4 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
        />
        {error ? <InlineError>{error}</InlineError> : null}
        <div className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          ⌘↵ sends. Payload cap {formatBytes(maxPayloadBytes > 0 ? maxPayloadBytes : 1024 * 1024)}; control
          frames max {MAX_CONTROL_PAYLOAD_BYTES} B.
        </div>
      </div>
    </div>
  );
}

export function FramesTab({
  exchangeId,
  blobCache,
  protocol,
}: {
  exchangeId: string;
  blobCache: BlobCache;
  protocol?: string;
}) {
  const mqtt = (protocol ?? '').toLowerCase().startsWith('mqtt');
  const [page, setPage] = useState<WsFramePageResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [appended, setAppended] = useState<WebSocketFrameRow[]>([]);
  const [direction, setDirection] = useState<FrameDirectionFilter>('all');
  const [kind, setKind] = useState<FrameKindFilter>('all');
  const [scope, setScope] = useState<'preview' | 'payload'>('preview');
  const [query, setQuery] = useState('');
  const [payloadQuery, setPayloadQuery] = useState('');
  const [payloadResult, setPayloadResult] = useState<WsFramePageResult | null>(null);
  const [payloadLoading, setPayloadLoading] = useState(false);
  const [payloadError, setPayloadError] = useState<string | null>(null);
  const [selectedSequence, setSelectedSequence] = useState<number | null>(null);
  const [selectedSnapshot, setSelectedSnapshot] = useState<WebSocketFrameRow | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerSeed, setComposerSeed] = useState<WebSocketFrameRow | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const generationRef = useRef(0);
  const inFlightRef = useRef(-1);
  const payloadGenerationRef = useRef(0);
  const payloadQueryRef = useRef('');
  payloadQueryRef.current = payloadQuery;

  const load = useCallback(
    async (silent = false) => {
      const generation = generationRef.current;
      if (inFlightRef.current === generation) return;
      inFlightRef.current = generation;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const result = await window.htk.capture.wsFrames({ exchangeId });
        if (generation !== generationRef.current) return;
        setPage(result);
        setError(null);
        setAppended((current) =>
          current.filter(
            (frame) => !result.frames.some((stored) => stored.sequence === frame.sequence),
          ),
        );
      } catch (err) {
        if (generation !== generationRef.current) return;
        setError(describeError(err));
      } finally {
        if (inFlightRef.current === generation) inFlightRef.current = -1;
        if (generation === generationRef.current) setLoading(false);
      }
    },
    [exchangeId],
  );

  const runPayloadSearch = useCallback(
    async (queryValue: string) => {
      const trimmed = queryValue.trim();
      const generation = ++payloadGenerationRef.current;
      if (!trimmed) {
        setPayloadQuery('');
        setPayloadResult(null);
        setPayloadLoading(false);
        setPayloadError(null);
        return;
      }
      setPayloadQuery(trimmed);
      setPayloadLoading(true);
      setPayloadError(null);
      try {
        const result = await window.htk.capture.wsFrames({ exchangeId, query: trimmed });
        if (generation !== payloadGenerationRef.current) return;
        setPayloadResult(result);
        setPayloadLoading(false);
      } catch (err) {
        if (generation !== payloadGenerationRef.current) return;
        setPayloadError(describeError(err));
        setPayloadResult(null);
        setPayloadLoading(false);
      }
    },
    [exchangeId],
  );

  // Reset state when the exchange changes and load its frames.
  useEffect(() => {
    generationRef.current += 1;
    inFlightRef.current = -1;
    payloadGenerationRef.current += 1;
    setPage(null);
    setAppended([]);
    setError(null);
    setLoading(true);
    setDirection('all');
    setKind('all');
    setScope('preview');
    setQuery('');
    setPayloadQuery('');
    setPayloadResult(null);
    setPayloadLoading(false);
    setPayloadError(null);
    setSelectedSequence(null);
    setSelectedSnapshot(null);
    setComposerOpen(false);
    setComposerSeed(null);
    void load(false);
    return () => {
      generationRef.current += 1;
      payloadGenerationRef.current += 1;
    };
  }, [exchangeId, load]);

  // Poll liveness while the tunnel is open.
  useEffect(() => {
    if (!page?.live) return;
    const timer = window.setInterval(() => {
      void load(true);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [page?.live, load]);

  // Debounced full-payload search.
  useEffect(() => {
    if (scope !== 'payload') return;
    const trimmed = query.trim();
    if (!trimmed) {
      payloadGenerationRef.current += 1;
      setPayloadQuery('');
      setPayloadResult(null);
      setPayloadLoading(false);
      setPayloadError(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void runPayloadSearch(trimmed);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [scope, query, runPayloadSearch]);

  const localFrames = useMemo(() => {
    const stored = page?.frames ?? [];
    if (appended.length === 0) return stored;
    const storedSeqs = new Set(stored.map((frame) => frame.sequence));
    return [...stored, ...appended.filter((frame) => !storedSeqs.has(frame.sequence))].sort(
      (a, b) => a.sequence - b.sequence,
    );
  }, [page?.frames, appended]);

  const serverSearchActive = scope === 'payload' && payloadQuery.length > 0;
  const sourceFrames = serverSearchActive ? payloadResult?.frames ?? [] : localFrames;
  const filtersActive = direction !== 'all' || kind !== 'all' || (scope === 'preview' && query.trim().length > 0);

  const visible = useMemo(() => {
    if (!filtersActive) return sourceFrames;
    const needle = serverSearchActive ? '' : query.trim();
    return sourceFrames.filter((frame) => {
      if (!frameMatchesDirection(frame, direction)) return false;
      if (!mqtt && !frameMatchesKind(frame, kind)) return false;
      if (
        needle &&
        !(mqtt ? mqttFrameMatchesSearch(frame, needle) : frameMatchesSearch(frame, needle))
      ) {
        return false;
      }
      return true;
    });
  }, [sourceFrames, filtersActive, direction, kind, query, serverSearchActive, mqtt]);

  const selectedFrame = useMemo(() => {
    if (selectedSequence === null) return null;
    const found = sourceFrames.find((frame) => frame.sequence === selectedSequence);
    if (found) return found;
    return selectedSnapshot?.sequence === selectedSequence ? selectedSnapshot : null;
  }, [selectedSequence, sourceFrames, selectedSnapshot]);

  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 28,
    overscan: 16,
  });

  const selectFrame = (frame: WebSocketFrameRow) => {
    setSelectedSequence(frame.sequence);
    setSelectedSnapshot(frame);
  };

  const appendFrames = (frames: WebSocketFrameRow[]) => {
    if (frames.length === 0) return;
    setAppended((current) => {
      const seen = new Set(current.map((frame) => frame.sequence));
      const next = [...current];
      for (const frame of frames) {
        if (!seen.has(frame.sequence)) {
          seen.add(frame.sequence);
          next.push(frame);
        }
      }
      return next;
    });
  };

  const sendDraft = async (draft: ComposerDraft): Promise<WebSocketFrameRow[]> => {
    if (draft.fragments && draft.fragments.length > 0) {
      const frames = await window.htk.capture.sendWsFrames({
        exchangeId,
        clientToServer: draft.clientToServer,
        frames: draft.fragments,
      });
      appendFrames(frames);
      return frames;
    }
    const frame = await window.htk.capture.sendWsFrame({
      exchangeId,
      clientToServer: draft.clientToServer,
      opcode: draft.opcode,
      payloadBase64: draft.payloadBase64,
      fin: true,
      masked: draft.masked,
    });
    const frames = frame ? [frame] : [];
    appendFrames(frames);
    return frames;
  };

  const clearFilters = () => {
    setDirection('all');
    setKind('all');
    setScope('preview');
    setQuery('');
    setPayloadQuery('');
    setPayloadResult(null);
    setPayloadError(null);
    setPayloadLoading(false);
    payloadGenerationRef.current += 1;
  };

  const refresh = () => {
    void load(false);
    if (serverSearchActive) void runPayloadSearch(payloadQuery);
  };

  const live = Boolean(page?.live);
  const maxPayloadBytes = page?.maxFramePayloadBytes ?? 1024 * 1024;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <span className="font-mono text-[11px] text-[var(--htk-text-secondary)]">
          {page?.frames.length ?? 0} {mqtt ? 'packets' : 'frames'}
        </span>
        {serverSearchActive ? (
          <span className="min-w-0 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {payloadLoading
              ? `${payloadResult?.matched ?? 0} of ${payloadResult?.total ?? 0} matching…`
              : `${payloadResult?.matched ?? 0} of ${payloadResult?.total ?? 0} matching`}
          </span>
        ) : filtersActive ? (
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {visible.length} of {sourceFrames.length} visible
          </span>
        ) : null}
        {live ? (
          <span className="font-mono text-[10px] text-[var(--htk-signal)]">live</span>
        ) : page ? (
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">closed</span>
        ) : null}
        <div className="ml-auto flex items-center gap-1.5">
          <IconAction label="Refresh frames" onClick={refresh} disabled={loading}>
            <RefreshCw size={12} />
          </IconAction>
          {!mqtt ? (
            <ActionButton
              kind={composerOpen ? 'signal' : 'quiet'}
              onClick={() => {
                setComposerOpen((open) => !open);
                if (composerOpen) setComposerSeed(null);
              }}
            >
              <MessageSquarePlus size={11} /> Compose
            </ActionButton>
          ) : null}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5">
        <Segmented<FrameDirectionFilter>
          value={direction}
          onChange={setDirection}
          options={[
            { value: 'all', label: 'All' },
            { value: 'clientToServer', label: 'C→S' },
            { value: 'serverToClient', label: 'S→C' },
          ]}
        />
        {!mqtt ? (
          <Segmented<FrameKindFilter>
            value={kind}
            onChange={setKind}
            options={[
              { value: 'all', label: 'All' },
              { value: 'text', label: 'Text' },
              { value: 'binary', label: 'Binary' },
              { value: 'control', label: 'Control' },
            ]}
          />
        ) : null}
        <Segmented<'preview' | 'payload'>
          value={scope}
          onChange={setScope}
          options={[
            { value: 'preview', label: 'Preview' },
            { value: 'payload', label: 'Full payload' },
          ]}
        />
        <div className="relative flex min-w-[140px] flex-1 items-center">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={
              scope === 'payload'
                ? mqtt
                  ? 'Search full packet hex…'
                  : 'Search full payloads…'
                : mqtt
                  ? 'Search packet previews…'
                  : 'Search previews…'
            }
            spellCheck={false}
            className="h-6 w-full rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 pr-6 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear frame search"
              onClick={() => setQuery('')}
              className="absolute right-1 flex h-5 w-5 items-center justify-center rounded text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            >
              <X size={11} />
            </button>
          ) : null}
        </div>
        {filtersActive || query ? (
          <ActionButton kind="quiet" onClick={clearFilters}>
            Clear
          </ActionButton>
        ) : null}
      </div>

      {payloadError ? (
        <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1 font-mono text-[10px] text-[var(--htk-danger)]">
          Payload search failed: {payloadError}
        </div>
      ) : null}
      {error && (page?.frames.length ?? 0) > 0 ? (
        <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1 font-mono text-[10px] text-[var(--htk-danger)]">
          Refresh failed: {error}
        </div>
      ) : null}

      <div className="grid h-6 shrink-0 grid-cols-[40px_34px_54px_64px_82px_1fr] items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        <span>#</span>
        <span>Dir</span>
        <span>{mqtt ? 'Packet' : 'Opcode'}</span>
        <span>Len</span>
        <span>Time</span>
        <span>Preview</span>
      </div>

      <div ref={listRef} className="min-h-0 flex-1 overflow-auto">
        {loading && !page ? (
          <EmptyState title={mqtt ? 'Loading MQTT packets' : 'Loading frames'} detail="" />
        ) : error && !page ? (
          <EmptyState
            title={mqtt ? 'Could not load MQTT packets' : 'Could not load frames'}
            detail={error}
            action={
              <ActionButton kind="outline" onClick={refresh}>
                Retry
              </ActionButton>
            }
          />
        ) : visible.length === 0 ? (
          <EmptyState
            title={
              localFrames.length === 0
                ? mqtt
                  ? 'No MQTT packets captured yet'
                  : 'No WebSocket frames captured yet'
                : mqtt
                  ? 'No MQTT packets match these filters'
                  : 'No frames match these filters'
            }
            detail={
              localFrames.length === 0
                ? mqtt
                  ? 'MQTT control packets and PUBLISH packets appear here as the broker exchanges them.'
                  : 'Frames appear here as the socket sends and receives them.'
                : 'Adjust the direction, kind or search filters.'
            }
            action={
              filtersActive || query ? (
                <ActionButton kind="outline" onClick={clearFilters}>
                  Clear filters
                </ActionButton>
              ) : undefined
            }
          />
        ) : (
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}>
            {virtualizer.getVirtualItems().map((virtual) => {
              const frame = visible[virtual.index];
              const selected = frame.sequence === selectedSequence;
              return (
                <div
                  key={frame.sequence}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtual.start}px)`,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => selectFrame(frame)}
                    className={cn(
                      'grid h-7 w-full grid-cols-[40px_34px_54px_64px_82px_1fr] items-center gap-2 border-b border-[var(--htk-hairline)] px-3 text-left outline-none transition-colors',
                      selected
                        ? 'bg-[var(--htk-signal-dim)]'
                        : 'bg-transparent hover:bg-[color-mix(in_srgb,var(--htk-raised)_60%,transparent)]',
                    )}
                  >
                    <span className="htk-numeric text-[var(--htk-text-tertiary)]">{frame.sequence}</span>
                    <span
                      className="font-mono text-[11px] font-medium"
                      title={
                        mqtt
                          ? mqttFrameDirectionLabel(frame.clientToServer)
                          : frameDirectionLabel(frame)
                      }
                      style={{ color: frame.clientToServer ? 'var(--htk-signal)' : 'var(--htk-info)' }}
                    >
                      {frame.clientToServer ? (mqtt ? 'C→B' : 'C→S') : mqtt ? 'B→C' : 'S→C'}
                    </span>
                    <span className="htk-data truncate text-[var(--htk-text-secondary)]">
                      {mqtt
                        ? mqttFrameInfo(frame).typeName
                        : frameOpcodeLabel(frame.opcode)}
                    </span>
                    <span className="htk-numeric truncate text-[var(--htk-text-tertiary)]">
                      {mqtt ? `${frame.length} B` : frameSizeLabel(frame)}
                    </span>
                    <span className="htk-numeric truncate text-[var(--htk-text-tertiary)]">
                      {formatTime(frame.timestampMs)}
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      {frame.injected ? <MiniTag label="inj" color="var(--htk-warn)" /> : null}
                      {frame.truncated || frame.payloadTruncated ? (
                        <MiniTag label="trunc" color="var(--htk-warn)" />
                      ) : null}
                      {frame.reassembled ? <MiniTag label="reasm" color="var(--htk-info)" /> : null}
                      <span
                        className={cn(
                          'htk-data min-w-0 flex-1 truncate',
                          selected ? 'text-[var(--htk-text-primary)]' : 'text-[var(--htk-text-secondary)]',
                        )}
                      >
                        {mqtt ? mqttFramePreview(frame) : framePreview(frame)}
                      </span>
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {composerOpen ? (
        <FrameComposer
          key={`composer-${composerSeed?.sequence ?? 'new'}`}
          live={live}
          maxPayloadBytes={maxPayloadBytes}
          seed={composerSeed}
          blobCache={blobCache}
          onSend={sendDraft}
          onClose={() => {
            setComposerOpen(false);
            setComposerSeed(null);
          }}
        />
      ) : null}

      <div className="flex h-[240px] max-h-[45%] min-h-[160px] shrink-0 flex-col border-t border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
        {selectedFrame ? (
          <FrameDetail
            key={`${selectedFrame.sequence}-${selectedFrame.payloadBlobId}`}
            frame={selectedFrame}
            live={live}
            mqtt={mqtt}
            blobCache={blobCache}
            onEditAndSend={() => {
              setComposerSeed(selectedFrame);
              setComposerOpen(true);
            }}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
            {mqtt ? 'Select a packet to inspect its bytes' : 'Select a frame to inspect its payload'}
          </div>
        )}
      </div>
    </div>
  );
}
