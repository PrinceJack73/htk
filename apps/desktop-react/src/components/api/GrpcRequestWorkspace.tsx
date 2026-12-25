import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileCode2,
  FolderOpen,
  RefreshCw,
  Send,
  Square,
  XCircle,
} from 'lucide-react';
import type { ApiStreamEnvelope, ApiStreamEventRow } from '@shared/contract';
import type { ApiWorkspace } from '@/lib/use-api';
import type { GrpcCallMode, RequestBodyModel } from '@/lib/api-model';
import {
  GrpcFrameCodec,
  ProtoDecodeException,
  buildGrpcBidiOpenDocument,
  buildGrpcStreamDocument,
  decodeMessage,
  decompressGrpcMessage,
  encodeGrpcClientFrame,
  messageTemplate,
  parseGrpcStatus,
  parseProtoSchema,
  type GrpcCompression,
  type GrpcTransport,
  type ProtoSchema,
} from '@/lib/api/grpc';
import { base64ToBytes, bytesToBase64, bytesToUtf8 } from '@/lib/api/encoding';
import { CodeEditor } from '@/components/htk/CodeEditor';
import { InputContextMenu } from '@/components/htk/InputContextMenu';
import { cn } from '@/lib/utils';
import { Button, Input, Label, Modal, Notice, Segmented, Select } from './ui';

interface StoredProto {
  sourceName: string;
  text: string;
  message: string;
}

type CompressionOption = GrpcCompression;

interface GrpcMessageRow {
  index: number;
  size: number;
  compressed: boolean;
  decoded: string;
  receivedAt: number;
}

interface GrpcSentRow {
  json: string;
  byteCount: number;
  at: number;
}

interface ComposerCall {
  streamId: string;
  running: boolean;
  done: boolean;
  cancelled: boolean;
  sendClosed: boolean;
  status: number;
  protocol: string;
  finalUrl: string;
  headers: Record<string, string>;
  trailers: Record<string, string>;
  messages: GrpcMessageRow[];
  sent: GrpcSentRow[];
  grpcStatus: number | null;
  grpcMessage: string | null;
  error: string | null;
  durationMs: number;
  receivedBytes: number;
  startedAt: number;
}

function initCall(streamId: string): ComposerCall {
  return {
    streamId,
    running: true,
    done: false,
    cancelled: false,
    sendClosed: false,
    status: 0,
    protocol: '',
    finalUrl: '',
    headers: {},
    trailers: {},
    messages: [],
    sent: [],
    grpcStatus: null,
    grpcMessage: null,
    error: null,
    durationMs: 0,
    receivedBytes: 0,
    startedAt: Date.now(),
  };
}

function parseMetadata(text: string): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) {
      throw new Error('Metadata lines must be "key: value".');
    }
    metadata[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
  }
  return metadata;
}

function responseCompressionFromHeaders(headers: Record<string, string>): CompressionOption {
  const raw = (headers['grpc-encoding'] ?? '').split(',')[0].trim().toLowerCase();
  if (!raw || raw === 'identity') return 'identity';
  if (raw === 'gzip' || raw === 'deflate') return raw;
  throw new Error(`Unsupported grpc-encoding "${raw}". This client supports identity, gzip, deflate.`);
}

function headersRecord(
  headers: { name?: string; key?: string; value: string }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const header of headers) {
    const name = (header.name ?? header.key ?? '').trim().toLowerCase();
    if (name) out[name] = header.value;
  }
  return out;
}

function ProtoSchemaModal({
  initial,
  onApply,
  onClose,
}: {
  initial: StoredProto | null;
  onApply: (schema: ProtoSchema, sourceName: string, text: string, message: string) => void;
  onClose: () => void;
}) {
  const [sourceName, setSourceName] = useState(initial?.sourceName ?? 'schema.proto');
  const [text, setText] = useState(initial?.text ?? '');
  const [message, setMessage] = useState(initial?.message ?? '');
  const [error, setError] = useState<string | null>(null);
  const parsed = useMemo(() => {
    if (!text.trim()) return null;
    try {
      return { schema: parseProtoSchema(text), error: null as string | null };
    } catch (err) {
      return { schema: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [text]);
  const messages = parsed?.schema?.userMessages ?? [];
  const selectedMessage = useMemo(() => {
    if (!parsed?.schema) return '';
    if (message && parsed.schema.message(message)) return parsed.schema.message(message)!.fullName;
    return messages[0]?.fullName ?? '';
  }, [parsed, message, messages]);

  const chooseFile = async () => {
    try {
      const picked = await window.htk.dialogs.openFile([
        { name: 'Protocol buffer schema', extensions: ['proto', 'txt'] },
      ]);
      if (!picked) return;
      setSourceName(picked.name);
      setText(bytesToUtf8(base64ToBytes(picked.base64)));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const apply = () => {
    if (!parsed?.schema) {
      setError(parsed?.error ?? 'Choose or paste a .proto schema first.');
      return;
    }
    if (!selectedMessage) {
      setError('The schema has no message definitions.');
      return;
    }
    onApply(parsed.schema, sourceName, text, selectedMessage);
    onClose();
  };

  return (
    <Modal
      title="gRPC schema"
      subtitle="Load a .proto file to encode request messages and decode response messages."
      icon={<FileCode2 size={16} />}
      onClose={onClose}
      width={660}
      height={560}
    >
      <div className="space-y-3 p-4">
        <div className="flex items-center gap-2">
          <Label className="flex-1">Schema source</Label>
          <Button size="sm" onClick={() => void chooseFile()}>
            <FolderOpen size={12} /> Choose .proto file
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Input
            value={sourceName}
            onChange={setSourceName}
            placeholder="schema.proto"
            className="min-w-[160px] flex-1"
          />
          <span className="text-[11px] text-[var(--htk-text-tertiary)]">or paste below</span>
        </div>
        <textarea
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
          rows={12}
          spellCheck={false}
          placeholder={'syntax = "proto3";\npackage demo;\nmessage HelloRequest {\n  string name = 1;\n}'}
          className="htk-data w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
        />
        {parsed?.error ? <Notice tone="danger">{parsed.error}</Notice> : null}
        {parsed?.schema ? (
          <div className="grid grid-cols-[1fr_180px] gap-2">
            <div>
              <Label>Default message</Label>
              <Select
                value={selectedMessage}
                onChange={(value) => setMessage(value)}
                options={messages.map((item) => ({
                  value: item.fullName,
                  label: item.fullName,
                }))}
                className="mt-1 w-full"
              />
            </div>
            <div className="pt-4 text-[11px] text-[var(--htk-text-secondary)]">
              {messages.length} messages · {parsed.schema.userEnums.length} enums
            </div>
          </div>
        ) : null}
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <div className="flex justify-end gap-2">
          <Button size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="signal" disabled={!parsed?.schema} onClick={apply}>
            Use schema
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function GrpcRequestWorkspace({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  const initialBody = request?.body;
  const [url, setUrlState] = useState(request?.url ?? '');
  const [schema, setSchemaState] = useState<ProtoSchema | null>(null);
  const [schemaSourceName, setSchemaSourceNameState] = useState(
    initialBody?.grpcSchemaName ?? '',
  );
  const [schemaText, setSchemaTextState] = useState(initialBody?.grpcSchemaText ?? '');
  const [messageName, setMessageNameState] = useState(initialBody?.grpcMessageName ?? '');
  const [metadata, setMetadataState] = useState(initialBody?.grpcMetadata ?? '');
  const [body, setBodyState] = useState(initialBody?.text ?? '{}');
  const [compression, setCompressionState] = useState<CompressionOption>(
    (initialBody?.grpcCompression as CompressionOption) || 'identity',
  );
  const [transport, setTransportState] = useState<GrpcTransport>(
    (initialBody?.grpcTransport as GrpcTransport) || 'auto',
  );
  const [bidiMode, setBidiModeState] = useState<GrpcCallMode>(
    (initialBody?.grpcMode as GrpcCallMode) || 'unary',
  );
  const [error, setError] = useState<string | null>(null);
  const [schemaOpen, setSchemaOpen] = useState(false);
  const [call, setCallState] = useState<ComposerCall | null>(null);
  const [busy, setBusy] = useState(false);

  const schemaRef = useRef<ProtoSchema | null>(null);
  const messageNameRef = useRef(initialBody?.grpcMessageName ?? '');
  const compressionRef = useRef<CompressionOption>(
    (initialBody?.grpcCompression as CompressionOption) || 'identity',
  );
  const callRef = useRef<ComposerCall | null>(null);
  const streamIdRef = useRef<string | null>(null);
  const codecRef = useRef(new GrpcFrameCodec());
  const responseEncodingRef = useRef<CompressionOption>('identity');
  const pendingEventsRef = useRef<Map<string, ApiStreamEventRow[]>>(new Map());
  const eventQueueRef = useRef<Promise<void>>(Promise.resolve());

  const patchBody = (patch: Partial<RequestBodyModel>) => {
    workspace.updateSelectedRequest((current) => ({
      ...current,
      body: { ...current.body, ...patch },
    }));
  };
  const setUrl = (value: string) => {
    setUrlState(value);
    workspace.updateSelectedRequest((current) => ({ ...current, url: value }));
  };
  const setSchemaSourceName = (value: string) => setSchemaSourceNameState(value);
  const setSchemaText = (value: string) => setSchemaTextState(value);
  const setSchema = (value: ProtoSchema | null) => {
    schemaRef.current = value;
    setSchemaState(value);
  };
  const setMessageName = (value: string) => {
    messageNameRef.current = value;
    setMessageNameState(value);
    patchBody({ grpcMessageName: value });
  };
  const setMetadata = (value: string) => {
    setMetadataState(value);
    patchBody({ grpcMetadata: value });
  };
  const setBody = (value: string) => {
    setBodyState(value);
    patchBody({ text: value });
  };
  const setCompression = (value: CompressionOption) => {
    compressionRef.current = value;
    setCompressionState(value);
    patchBody({ grpcCompression: value });
  };
  const setTransport = (value: GrpcTransport) => {
    setTransportState(value);
    patchBody({ grpcTransport: value });
  };
  const setBidiMode = (value: GrpcCallMode) => {
    setBidiModeState(value);
    patchBody({ grpcMode: value });
  };
  const setCall = (updater: ComposerCall | null | ((prev: ComposerCall | null) => ComposerCall | null)) => {
    const next =
      typeof updater === 'function'
        ? (updater as (prev: ComposerCall | null) => ComposerCall | null)(callRef.current)
        : updater;
    callRef.current = next;
    setCallState(next);
  };

  useEffect(() => {
    if (!schemaText.trim()) return;
    try {
      const parsed = parseProtoSchema(schemaText);
      setSchema(parsed);
      const initialMessage = parsed.message(messageName) ?? parsed.userMessages[0] ?? null;
      if (initialMessage && !messageName) {
        messageNameRef.current = initialMessage.fullName;
        setMessageNameState(initialMessage.fullName);
      }
    } catch {
      // Ignore an unreadable stored schema until the user replaces it.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applySchema = (parsed: ProtoSchema, sourceName: string, text: string, message: string) => {
    setSchema(parsed);
    setSchemaSourceName(sourceName);
    setSchemaText(text);
    const target = parsed.message(message) ?? parsed.userMessages[0] ?? null;
    let nextBody = body;
    if (target) {
      nextBody = messageTemplate(parsed, target.fullName);
      messageNameRef.current = target.fullName;
      setMessageNameState(target.fullName);
      setBodyState(nextBody);
    }
    patchBody({
      grpcSchemaName: sourceName,
      grpcSchemaText: text,
      grpcMessageName: target?.fullName ?? message,
      text: nextBody,
    });
    setError(null);
  };

  const useTemplate = () => {
    const activeSchema = schemaRef.current;
    const message = messageNameRef.current.trim();
    if (!activeSchema || !activeSchema.message(message)) return;
    setBody(messageTemplate(activeSchema, message));
    setError(null);
  };

  const updateCallForStream = useCallback(
    (streamId: string, mutate: (current: ComposerCall) => ComposerCall) => {
      if (streamIdRef.current !== streamId) return;
      setCall((prev) => {
        const base = prev && prev.streamId === streamId ? prev : initCall(streamId);
        return mutate(base);
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const processEvent = useCallback(
    async (streamId: string, event: ApiStreamEventRow) => {
      if (streamIdRef.current !== streamId) return;
      if (event.kind === 'headers') {
        const record = headersRecord(event.headers);
        updateCallForStream(streamId, (current) => {
          const nextHeaders = { ...current.headers, ...record };
          let compressionError: string | null = null;
          try {
            responseEncodingRef.current = responseCompressionFromHeaders(nextHeaders);
          } catch (err) {
            compressionError = err instanceof Error ? err.message : String(err);
          }
          const status = parseGrpcStatus(nextHeaders, current.trailers);
          return {
            ...current,
            status: event.status > 0 ? event.status : current.status,
            protocol: event.protocol || current.protocol,
            finalUrl: event.finalUrl || current.finalUrl,
            headers: nextHeaders,
            grpcStatus: status.code,
            grpcMessage: status.message,
            ...(compressionError
              ? { error: compressionError, running: false, done: true }
              : {}),
          };
        });
        return;
      }
      if (event.kind === 'trailers') {
        const record = headersRecord(event.trailers);
        updateCallForStream(streamId, (current) => {
          const nextTrailers = { ...current.trailers, ...record };
          const status = parseGrpcStatus(current.headers, nextTrailers);
          return {
            ...current,
            trailers: nextTrailers,
            grpcStatus: status.code,
            grpcMessage: status.message,
          };
        });
        return;
      }
      if (event.kind === 'data') {
        const chunk = base64ToBytes(event.dataBase64);
        let frames;
        try {
          frames = codecRef.current.addChunk(chunk);
        } catch (err) {
          updateCallForStream(streamId, (current) => ({
            ...current,
            error: `Could not split gRPC frames: ${err instanceof Error ? err.message : String(err)}`,
            running: false,
            done: true,
          }));
          return;
        }
        for (const frame of frames) {
          let payload = frame.message;
          let decodeError: string | null = null;
          try {
            if (frame.compressed) {
              payload = await decompressGrpcMessage(
                responseEncodingRef.current,
                frame.message,
              );
            }
            const activeSchema = schemaRef.current;
            const activeMessage = messageNameRef.current;
            let decoded: string;
            try {
              if (!activeSchema) throw new ProtoDecodeException('No schema loaded.');
              const value = decodeMessage(activeSchema, activeMessage, payload);
              decoded = JSON.stringify(value, null, 2);
            } catch (err) {
              decoded = `<decode failed: ${err instanceof Error ? err.message : String(err)}>`;
            }
            updateCallForStream(streamId, (current) => ({
              ...current,
              receivedBytes: current.receivedBytes + frame.message.length,
              messages: [
                ...current.messages,
                {
                  index: current.messages.length,
                  size: payload.length,
                  compressed: frame.compressed,
                  decoded,
                  receivedAt: Date.now(),
                },
              ],
            }));
          } catch (err) {
            decodeError = err instanceof Error ? err.message : String(err);
            updateCallForStream(streamId, (current) => ({
              ...current,
              receivedBytes: current.receivedBytes + frame.message.length,
              messages: [
                ...current.messages,
                {
                  index: current.messages.length,
                  size: frame.message.length,
                  compressed: frame.compressed,
                  decoded: `<decompress failed: ${decodeError}>`,
                  receivedAt: Date.now(),
                },
              ],
            }));
          }
        }
        updateCallForStream(streamId, (current) => ({
          ...current,
          receivedBytes: current.receivedBytes,
        }));
        return;
      }
      if (event.kind === 'complete') {
        updateCallForStream(streamId, (current) => {
          const pending = codecRef.current.pendingBytes;
          const duration =
            event.durationMs > 0
              ? event.durationMs
              : Date.now() - current.startedAt;
          return {
            ...current,
            status: event.status !== 0 ? event.status : current.status,
            durationMs: duration,
            protocol: event.protocol || current.protocol,
            finalUrl: event.finalUrl || current.finalUrl,
            running: false,
            done: true,
            ...(pending > 0
              ? {
                  error: `The stream ended with ${pending} bytes of an incomplete gRPC frame.`,
                }
              : {}),
          };
        });
        return;
      }
      if (event.kind === 'error') {
        updateCallForStream(streamId, (current) => ({
          ...current,
          error: event.error || 'The stream failed.',
          running: false,
          done: true,
        }));
      }
    },
    [updateCallForStream],
  );

  useEffect(() => {
    if (typeof window.htk.api?.onStreamEvent !== 'function') return;
    const unsubscribe = window.htk.api.onStreamEvent((envelope: ApiStreamEnvelope) => {
      const { streamId, event } = envelope;
      if (streamIdRef.current === streamId) {
        eventQueueRef.current = eventQueueRef.current
          .then(() => processEvent(streamId, event))
          .catch(() => undefined);
      } else if (streamIdRef.current === null) {
        const list = pendingEventsRef.current.get(streamId) ?? [];
        list.push(event);
        pendingEventsRef.current.set(streamId, list);
      }
    });
    return () => unsubscribe();
  }, [processEvent]);

  const drainPending = (streamId: string) => {
    const pending = pendingEventsRef.current.get(streamId);
    if (!pending) return;
    pendingEventsRef.current.delete(streamId);
    for (const event of pending) {
      eventQueueRef.current = eventQueueRef.current
        .then(() => processEvent(streamId, event))
        .catch(() => undefined);
    }
  };

  const startEventStream = async (document: string, id: string) => {
    if (id) streamIdRef.current = id;
    codecRef.current.reset();
    responseEncodingRef.current = 'identity';
    setCall(initCall(id));
    if (id) drainPending(id);
  };

  const resetForNewCall = () => {
    streamIdRef.current = null;
    pendingEventsRef.current.clear();
    codecRef.current.reset();
    responseEncodingRef.current = 'identity';
  };

  const sendStream = async () => {
    const activeSchema = schemaRef.current;
    const message = messageNameRef.current.trim();
    if (!activeSchema) {
      setError('Choose or import a .proto schema first.');
      return;
    }
    if (!activeSchema.message(message)) {
      setError(`Unknown message "${message}".`);
      return;
    }
    let parsedMetadata: Record<string, string>;
    try {
      parsedMetadata = parseMetadata(metadata);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setError(null);
    setBusy(true);
    resetForNewCall();
    try {
      const document = await buildGrpcStreamDocument({
        schema: activeSchema,
        messageName: message,
        url,
        messageJson: body,
        metadata: parsedMetadata,
        compression: compressionRef.current,
        transport,
      });
      const result = await window.htk.api.streamApiRequest(document);
      if (result.error || !result.streamId) {
        throw new Error(result.error || 'Could not start the gRPC stream.');
      }
      await startEventStream(document, result.streamId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCall(null);
    } finally {
      setBusy(false);
    }
  };

  const sendBidiMessage = async () => {
    const activeSchema = schemaRef.current;
    const message = messageNameRef.current.trim();
    if (!activeSchema) {
      setError('Choose or import a .proto schema first.');
      return;
    }
    if (!activeSchema.message(message)) {
      setError(`Unknown message "${message}".`);
      return;
    }
    let parsedMetadata: Record<string, string>;
    try {
      parsedMetadata = parseMetadata(metadata);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    const current = callRef.current;
    if (current?.done) {
      setError('The call is already finished. Clear it to start another.');
      return;
    }
    if (current?.sendClosed) {
      setError('The send side is already closed.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const encoded = await encodeGrpcClientFrame({
        schema: activeSchema,
        messageName: message,
        messageJson: body,
        compression: compressionRef.current,
      });
      let streamId = streamIdRef.current;
      if (!streamId || !callRef.current || callRef.current.done) {
        resetForNewCall();
        const document = buildGrpcBidiOpenDocument({
          url,
          metadata: parsedMetadata,
          compression: compressionRef.current,
          transport,
        });
        const result = await window.htk.api.bidiApiRequest(document);
        if (result.error || !result.streamId) {
          throw new Error(result.error || 'Could not start the gRPC call.');
        }
        streamId = result.streamId;
        await startEventStream(document, streamId);
      }
      await window.htk.api.sendBidiData(streamId, bytesToBase64(encoded.frame));
      setCall((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          sent: [
            ...prev.sent,
            {
              json: body,
              byteCount: encoded.frame.length,
              at: Date.now(),
            },
          ],
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const closeSend = async () => {
    const streamId = streamIdRef.current;
    if (!streamId || !callRef.current || callRef.current.sendClosed) return;
    try {
      await window.htk.api.closeBidi(streamId);
      setCall((prev) => (prev ? { ...prev, sendClosed: true } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const cancelCall = async () => {
    const streamId = streamIdRef.current;
    if (!streamId) return;
    try {
      await window.htk.api.cancelStream(streamId);
    } catch {
      // Best effort.
    }
    setCall((prev) =>
      prev
        ? {
            ...prev,
            running: false,
            done: true,
            cancelled: true,
            durationMs: Date.now() - prev.startedAt,
          }
        : prev,
    );
  };

  const clearCall = () => {
    if (callRef.current?.running) void cancelCall();
    resetForNewCall();
    setCall(null);
    setError(null);
  };

  const isBidi = bidiMode === 'clientStreaming' || bidiMode === 'bidi';
  const isStreamingMode = bidiMode === 'unary' || bidiMode === 'serverStreaming';
  const activeSchema = schema;
  const messageOptions = activeSchema
    ? activeSchema.userMessages.map((message) => ({
        value: message.fullName,
        label: message.fullName,
      }))
    : [];
  const callGrpcFailed = call?.grpcStatus != null && call.grpcStatus !== 0;
  const callStatusLabel = !call
    ? ''
    : call.running
      ? 'streaming'
      : call.cancelled
        ? 'cancelled'
        : call.error || callGrpcFailed
          ? 'failed'
          : 'complete';

  if (!request || !collection) return null;

  const collectionDirty = workspace.selectedCollectionKey
    ? workspace.dirty.has(workspace.selectedCollectionKey)
    : false;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        <span className="inline-flex h-8 shrink-0 items-center rounded-md border border-[color-mix(in_srgb,var(--htk-info)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-info)_10%,transparent)] px-2 font-mono text-[10px] font-medium text-[var(--htk-info)]">
          gRPC
        </span>
        <InputContextMenu>
          <Input
            value={url}
            onChange={setUrl}
            placeholder="https://api.example.com/pkg.Service/Method"
            className="h-8 min-w-0 flex-1 font-mono text-[12px]"
          />
        </InputContextMenu>
        <Button
          size="sm"
          onClick={() => void workspace.saveSelectedCollection()}
          disabled={!collectionDirty}
        >
          Save
        </Button>
        {collectionDirty ? (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--htk-warn)]"
            title="Unsaved changes"
          />
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 gap-3 p-3">
        <div className="flex w-[420px] shrink-0 flex-col gap-2 overflow-auto pr-1">
          <div className="flex items-center gap-2">
            <Label>Schema</Label>
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--htk-text-secondary)]">
              {activeSchema
                ? schemaSourceName || 'schema.proto'
                : 'No schema loaded'}
            </span>
            <Button size="sm" onClick={() => setSchemaOpen(true)}>
              <FolderOpen size={12} /> {activeSchema ? 'Change' : 'Choose'}
            </Button>
          </div>
          {!activeSchema ? (
            <Notice tone="warn">
              Load a .proto schema first; the composer needs the request message definition.
            </Notice>
          ) : (
            <div className="text-[11px] text-[var(--htk-text-tertiary)]">
              {activeSchema.userMessages.length} messages · schema-aware JSON
            </div>
          )}
          <div>
            <div className="flex items-center gap-2">
              <Label className="flex-1">Request message</Label>
              <Button size="xs" variant="quiet" disabled={!activeSchema} onClick={useTemplate}>
                <RefreshCw size={10} /> Template
              </Button>
            </div>
            {messageOptions.length > 0 ? (
              <Select
                value={messageName}
                onChange={(value) => {
                  setMessageName(value);
                  if (activeSchema) setBody(messageTemplate(activeSchema, value));
                }}
                options={messageOptions}
                className="mt-1 w-full"
              />
            ) : (
              <Input
                value={messageName}
                onChange={setMessageName}
                placeholder="package.Message"
                className="mt-1"
              />
            )}
          </div>
          <div>
            <Label>Metadata (optional, key: value per line)</Label>
            <textarea
              value={metadata}
              onChange={(event) => setMetadata(event.target.value)}
              rows={2}
              spellCheck={false}
              placeholder={'authorization: Bearer …\nx-tenant: demo'}
              className="htk-data mt-1 w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-1.5 text-[11px] text-[var(--htk-text-primary)] outline-none"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Label>Compression</Label>
            {(['identity', 'gzip', 'deflate'] as CompressionOption[]).map((item) => (
              <button
                key={item}
                type="button"
                disabled={!!call?.running}
                onClick={() => setCompression(item)}
                className={cn(
                  'h-6 rounded border px-2 text-[11px] uppercase outline-none disabled:opacity-50',
                  compression === item
                    ? 'border-[var(--htk-signal)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                    : 'border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
                )}
              >
                {item}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Label>Transport</Label>
            {(['auto', 'h2', 'h3'] as GrpcTransport[]).map((item) => (
              <button
                key={item}
                type="button"
                disabled={!!call?.running}
                onClick={() => setTransport(item)}
                className={cn(
                  'h-6 rounded border px-2 text-[11px] uppercase outline-none disabled:opacity-50',
                  transport === item
                    ? 'border-[var(--htk-signal)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                    : 'border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
                )}
              >
                {item}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Label>Mode</Label>
            <Select
              value={bidiMode}
              disabled={!!call?.running}
              onChange={(value) => setBidiMode(value as GrpcCallMode)}
              options={[
                { value: 'unary', label: 'Unary' },
                { value: 'serverStreaming', label: 'Server streaming' },
                { value: 'clientStreaming', label: 'Client streaming' },
                { value: 'bidi', label: 'Bidirectional' },
              ]}
              className="h-6 text-[11px]"
            />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <Label className="flex-1">Message JSON</Label>
              <span className="truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                framed · application/grpc+proto
              </span>
            </div>
            <div className="mt-1 h-[180px] overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
              <CodeEditor
                value={body}
                language="json"
                onChange={setBody}
                ariaLabel="gRPC message JSON"
              />
            </div>
          </div>
          {error ? <Notice tone="danger">{error}</Notice> : null}
          <div className="flex flex-wrap items-center gap-2">
            {isStreamingMode ? (
              <Button
                variant="signal"
                disabled={busy || !!call?.running}
                onClick={() => void sendStream()}
              >
                <Send size={13} />
                {busy
                  ? 'Starting…'
                  : call?.running
                    ? 'Streaming…'
                    : bidiMode === 'unary'
                      ? 'Send'
                      : 'Send stream'}
              </Button>
            ) : (
              <Button
                variant="signal"
                disabled={busy || !!(call?.done || call?.sendClosed)}
                onClick={() => void sendBidiMessage()}
              >
                <Send size={13} />
                {busy ? 'Sending…' : call ? 'Send message' : 'Open & send'}
              </Button>
            )}
            {isBidi && call?.running && !call?.sendClosed ? (
              <Button size="sm" variant="outline" onClick={() => void closeSend()}>
                Close send
              </Button>
            ) : null}
            {call?.running ? (
              <Button size="sm" variant="danger" onClick={() => void cancelCall()}>
                <Square size={11} /> Cancel
              </Button>
            ) : null}
            {call && !call.running ? (
              <Button size="sm" onClick={clearCall}>
                Clear
              </Button>
            ) : null}
          </div>
          <div className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            https required · auto prefers h3
          </div>
        </div>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
          {!call ? (
            <div className="flex flex-1 items-center justify-center p-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
              {isStreamingMode
                ? 'Send a request to watch response headers, messages and trailers.'
                : 'Open the call and send a message to watch headers, messages and trailers.'}
            </div>
          ) : (
            <>
              <div className="shrink-0 border-b border-[var(--htk-hairline)] p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase"
                    style={{
                      color: call.running
                        ? 'var(--htk-info)'
                        : call.error || callGrpcFailed
                          ? 'var(--htk-danger)'
                          : 'var(--htk-signal)',
                      borderColor: `color-mix(in srgb, ${
                        call.running
                          ? 'var(--htk-info)'
                          : call.error || callGrpcFailed
                            ? 'var(--htk-danger)'
                            : 'var(--htk-signal)'
                      } 35%, transparent)`,
                    }}
                  >
                    {callStatusLabel}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--htk-text-primary)]">
                    {call.status ? `HTTP ${call.status}` : 'awaiting headers'}
                  </span>
                  {call.protocol ? (
                    <span className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                      {call.protocol}
                    </span>
                  ) : null}
                  <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {call.messages.length} messages · {call.receivedBytes} bytes ·{' '}
                    {call.durationMs || (call.running ? Date.now() - call.startedAt : 0)} ms
                  </span>
                </div>
                {call.grpcStatus != null ? (
                  <div className="mt-1.5 flex items-start gap-2">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase',
                        call.grpcStatus === 0
                          ? 'border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                          : 'border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_10%,transparent)] text-[var(--htk-danger)]',
                      )}
                    >
                      {call.grpcStatus === 0 ? (
                        <CheckCircle2 size={10} />
                      ) : (
                        <XCircle size={10} />
                      )}
                      {call.grpcStatus === 0 ? 'gRPC OK' : `gRPC ${call.grpcStatus}`}
                    </span>
                    {call.grpcMessage ? (
                      <span
                        className="min-w-0 flex-1 line-clamp-2 text-[11px]"
                        style={{
                          color:
                            call.grpcStatus === 0
                              ? 'var(--htk-text-secondary)'
                              : 'var(--htk-danger)',
                        }}
                      >
                        {call.grpcMessage}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {Object.keys(call.headers).length > 0 ? (
                <div className="max-h-[110px] shrink-0 overflow-auto border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2.5 py-1.5">
                  <Label>Headers</Label>
                  <div className="mt-1 space-y-0.5 font-mono text-[11px]">
                    {Object.entries(call.headers).map(([key, value]) => (
                      <div key={key} className="flex gap-2">
                        <span className="w-[160px] shrink-0 truncate text-[var(--htk-text-tertiary)]">
                          {key}
                        </span>
                        <span className="min-w-0 flex-1 break-all text-[var(--htk-text-secondary)]">
                          {value}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="min-h-0 flex-1 overflow-auto p-2">
                {isBidi && call.sent.length > 0 ? (
                  <div className="mb-2 space-y-1.5">
                    {call.sent.map((sent, index) => (
                      <div
                        key={index}
                        className="rounded-md border border-[color-mix(in_srgb,var(--htk-info)_28%,transparent)] bg-[var(--htk-surface)] p-2"
                      >
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[9px] uppercase text-[var(--htk-info)]">
                            Sent {index}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                            {sent.byteCount} B
                          </span>
                        </div>
                        <pre className="htk-data mt-1 whitespace-pre-wrap break-all text-[11px] text-[var(--htk-text-primary)]">
                          {sent.json}
                        </pre>
                      </div>
                    ))}
                  </div>
                ) : null}
                {call.messages.length === 0 ? (
                  <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
                    {call.running
                      ? 'Waiting for response messages…'
                      : 'No gRPC messages in the response.'}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {call.messages.map((message) => (
                      <div
                        key={message.index}
                        className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2"
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                            Message {message.index}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                            {message.size} B
                          </span>
                          {message.compressed ? (
                            <span className="rounded border border-[var(--htk-hairline)] px-1 font-mono text-[9px] uppercase text-[var(--htk-warn)]">
                              compressed
                            </span>
                          ) : null}
                          <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                            {message.receivedAt - call.startedAt} ms
                          </span>
                        </div>
                        <pre className="htk-data mt-1.5 whitespace-pre-wrap break-all text-[11px] leading-[1.45] text-[var(--htk-text-primary)]">
                          {message.decoded}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {Object.keys(call.trailers).length > 0 ? (
                <div className="max-h-[110px] shrink-0 overflow-auto border-t border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2.5 py-1.5">
                  <Label>Trailers</Label>
                  <div className="mt-1 space-y-0.5 font-mono text-[11px]">
                    {Object.entries(call.trailers).map(([key, value]) => (
                      <div key={key} className="flex gap-2">
                        <span className="w-[160px] shrink-0 truncate text-[var(--htk-text-tertiary)]">
                          {key}
                        </span>
                        <span className="min-w-0 flex-1 break-all text-[var(--htk-text-secondary)]">
                          {value}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {call.error ? (
                <div className="shrink-0 border-t border-[var(--htk-hairline)] p-2.5 text-[11px] text-[var(--htk-danger)]">
                  {call.error}
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
      {schemaOpen ? (
        <ProtoSchemaModal
          initial={
            schemaText
              ? { sourceName: schemaSourceName, text: schemaText, message: messageName }
              : null
          }
          onApply={applySchema}
          onClose={() => setSchemaOpen(false)}
        />
      ) : null}
    </div>
  );
}
