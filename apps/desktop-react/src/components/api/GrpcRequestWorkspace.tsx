import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileCode2,
  FolderOpen,
  RefreshCw,
  Send,
  Square,
  XCircle,
} from 'lucide-react';
import type {
  ApiStreamEnvelope,
  ApiStreamEventRow,
} from '@shared/contract';
import type {
  GrpcReflectedMethod,
  GrpcReflectedService,
} from '@shared/grpc-reflection';
import type { ApiWorkspace } from '@/lib/use-api';
import { type GrpcCallMode, type RequestBodyModel } from '@/lib/api-model';
import {
  GrpcFrameCodec,
  ProtoDecodeException,
  buildGrpcBidiOpenDocument,
  buildGrpcStreamDocument,
  decodeGrpcStatusDetail,
  decodeMessage,
  decompressGrpcMessage,
  encodeGrpcClientFrame,
  formatGrpcTimeout,
  grpcMethodPathFromUrl,
  grpcMethodUrl,
  grpcModeForMethod,
  grpcStatusName,
  messageTemplate,
  parseGrpcStatus,
  parseProtoSchema,
  type GrpcCompression,
  type GrpcStatusDetails,
  type GrpcTransport,
  type ProtoSchema,
} from '@/lib/api/grpc';
import { base64ToBytes, bytesToBase64, bytesToUtf8 } from '@/lib/api/encoding';
import { CodeEditor } from '@/components/htk/CodeEditor';
import { InputContextMenu } from '@/components/htk/InputContextMenu';
import { cn } from '@/lib/utils';
import { Button, Input, Label, Modal, Notice, Segmented, Select, Toggle } from './ui';

interface StoredProto {
  sourceName: string;
  text: string;
  message: string;
}

type CompressionOption = GrpcCompression;

interface GrpcMessageRow {
  index: number;
  size: number;
  wireSize: number;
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
  grpcStatusDetails: GrpcStatusDetails | null;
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
    grpcStatusDetails: null,
    error: null,
    durationMs: 0,
    receivedBytes: 0,
    startedAt: Date.now(),
  };
}

function describeReflectionError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return (
    raw
      .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
      .trim() || 'gRPC reflection failed.'
  );
}

function streamingLabel(method: GrpcReflectedMethod): string {
  if (method.clientStreaming && method.serverStreaming) return 'bidi';
  if (method.clientStreaming) return 'client stream';
  if (method.serverStreaming) return 'server stream';
  return 'unary';
}

function shortTypeName(schema: ProtoSchema, fullName: string): string {
  const clean = fullName.startsWith('.') ? fullName.slice(1) : fullName;
  const prefix = schema.package ? `${schema.package}.` : '';
  if (prefix && clean.startsWith(prefix)) return clean.slice(prefix.length);
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1) : clean;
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
  const [tls, setTlsState] = useState<boolean>(initialBody?.grpcTls ?? true);
  const [rootCa, setRootCaState] = useState(initialBody?.grpcRootCa ?? '');
  const [clientCert, setClientCertState] = useState(initialBody?.grpcClientCert ?? '');
  const [clientKey, setClientKeyState] = useState(initialBody?.grpcClientKey ?? '');
  const [serverName, setServerNameState] = useState(initialBody?.grpcServerName ?? '');
  const [timeoutText, setTimeoutText] = useState(
    String(request?.settings.timeoutMs ?? 60000),
  );
  const [error, setError] = useState<string | null>(null);
  const [reflecting, setReflecting] = useState(false);
  const [reflectionError, setReflectionError] = useState<string | null>(null);
  const [reflectionInfo, setReflectionInfo] = useState<{
    target: string;
    secure: boolean;
    version: string;
    files: number;
    at: number;
  } | null>(null);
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
  const setTls = (value: boolean) => {
    setTlsState(value);
    patchBody({ grpcTls: value });
  };
  const setRootCa = (value: string) => {
    setRootCaState(value);
    patchBody({ grpcRootCa: value });
  };
  const setClientCert = (value: string) => {
    setClientCertState(value);
    patchBody({ grpcClientCert: value });
  };
  const setClientKey = (value: string) => {
    setClientKeyState(value);
    patchBody({ grpcClientKey: value });
  };
  const setServerName = (value: string) => {
    setServerNameState(value);
    patchBody({ grpcServerName: value });
  };
  const verifyTls = request?.settings.verifyTls ?? true;
  const setVerifyTls = (value: boolean) => {
    workspace.updateSelectedRequest((current) => ({
      ...current,
      settings: { ...current.settings, verifyTls: value },
    }));
  };
  const chooseTlsFile = async (
    setValue: (value: string) => void,
    filters: { name: string; extensions: string[] }[],
  ) => {
    try {
      const picked = await window.htk.dialogs.openFile(filters);
      if (!picked) return;
      // Persist only the path; Electron main reads it at connect time and the
      // key material never enters metadata, logs or capture history.
      setValue(picked.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const timeoutMs = request?.settings.timeoutMs ?? 60000;
  const commitTimeout = (raw: string) => {
    const parsed = Number.parseInt(raw.trim(), 10);
    const next = Number.isFinite(parsed)
      ? Math.min(600000, Math.max(1, parsed))
      : timeoutMs;
    setTimeoutText(String(next));
    workspace.updateSelectedRequest((current) => ({
      ...current,
      settings: { ...current.settings, timeoutMs: next },
    }));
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

  const applyReflectedSchema = (
    parsed: ProtoSchema,
    sourceName: string,
    text: string,
    service: GrpcReflectedService | null,
    method: GrpcReflectedMethod | null,
  ) => {
    const target = method
      ? parsed.message(method.inputType) ?? parsed.userMessages[0] ?? null
      : parsed.userMessages[0] ?? null;
    const nextMessageName = target?.fullName ?? method?.inputType ?? messageNameRef.current;
    const nextBody = target ? messageTemplate(parsed, target.fullName) : body;
    const nextUrl =
      service && method
        ? grpcMethodUrl(url, service.name, method.name, { secure: tls }) || url
        : url;
    const nextMode = method ? grpcModeForMethod(method) : bidiMode;
    schemaRef.current = parsed;
    setSchemaState(parsed);
    setSchemaSourceNameState(sourceName);
    setSchemaTextState(text);
    messageNameRef.current = nextMessageName;
    setMessageNameState(nextMessageName);
    setBodyState(nextBody);
    setBidiModeState(nextMode);
    setUrlState(nextUrl);
    workspace.updateSelectedRequest((current) => ({
      ...current,
      url: nextUrl,
      body: {
        ...current.body,
        grpcSchemaName: sourceName,
        grpcSchemaText: text,
        grpcMessageName: nextMessageName,
        text: nextBody,
        grpcMode: nextMode,
      },
    }));
    setError(null);
  };

  const applyReflectionResult = (result: Awaited<ReturnType<typeof window.htk.api.reflectGrpcSchema>>) => {
    const parsed = parseProtoSchema(result.protoSource);
    const fromUrl = grpcMethodPathFromUrl(url);
    let service: GrpcReflectedService | null = null;
    let method: GrpcReflectedMethod | null = null;
    for (const candidateService of result.services) {
      for (const candidateMethod of candidateService.methods) {
        if (
          fromUrl &&
          candidateService.name === fromUrl.service &&
          candidateMethod.name === fromUrl.method
        ) {
          service = candidateService;
          method = candidateMethod;
          break;
        }
      }
      if (method) break;
    }
    if (!method) {
      const firstService = result.services.find((item) => item.methods.length > 0) ?? null;
      if (firstService) {
        service = firstService;
        method = firstService.methods[0] ?? null;
      }
    }
    applyReflectedSchema(
      parsed,
      `reflection · ${result.target}`,
      result.protoSource,
      service,
      method,
    );
    setReflectionInfo({
      target: result.target,
      secure: result.secure,
      version: result.reflectionVersion,
      files: result.files.length,
      at: Date.now(),
    });
  };

  const reflectSchema = async () => {
    if (reflecting) return;
    const target = url.trim();
    if (!target) {
      setReflectionError('Enter the gRPC target URL before fetching a schema.');
      return;
    }
    if (typeof window.htk.api?.reflectGrpcSchema !== 'function') {
      setReflectionError('gRPC server reflection is only available in the desktop app.');
      return;
    }
    if (!collection || !request) {
      setReflectionError('Select a gRPC request before fetching a schema.');
      return;
    }
    let resolved;
    try {
      resolved = await workspace.resolveGrpcRequestContext(collection, request, {
        url: target,
        metadataText: metadata,
      });
    } catch (err) {
      setReflectionError(err instanceof Error ? err.message : String(err));
      return;
    }
    const certParams: Record<string, string> = {};
    const addPemOrPath = (value: string, pemKey: string, pathKey: string) => {
      const trimmed = value.trim();
      if (!trimmed) return;
      if (/-----BEGIN [A-Z0-9 ]+-----/.test(trimmed)) certParams[pemKey] = trimmed;
      else certParams[pathKey] = trimmed;
    };
    addPemOrPath(resolved.rootCa, 'rootCertPem', 'rootCertPath');
    addPemOrPath(resolved.clientCert, 'clientCertPem', 'clientCertPath');
    addPemOrPath(resolved.clientKey, 'clientKeyPem', 'clientKeyPath');
    setReflecting(true);
    setReflectionError(null);
    try {
      const result = await window.htk.api.reflectGrpcSchema({
        target: resolved.url || target,
        tls,
        metadata: resolved.metadata,
        timeoutMs: resolved.timeoutMs,
        verifyTls: request.settings.verifyTls,
        ...(resolved.serverName ? { serverName: resolved.serverName } : {}),
        ...certParams,
      });
      applyReflectionResult(result);
    } catch (err) {
      setReflectionError(describeReflectionError(err));
    } finally {
      setReflecting(false);
    }
  };

  const selectReflectedMethod = (
    service: GrpcReflectedService,
    method: GrpcReflectedMethod,
  ) => {
    const activeSchema = schemaRef.current;
    if (!activeSchema) return;
    const sourceName =
      schemaSourceName ||
      (reflectionInfo ? `reflection · ${reflectionInfo.target}` : 'reflection');
    const source = schemaText || '';
    applyReflectedSchema(activeSchema, sourceName, source, service, method);
    setReflectionError(null);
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
            grpcStatusDetails: status.details,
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
            grpcStatusDetails: status.details,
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
                  wireSize: frame.message.length,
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
                  wireSize: frame.message.length,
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
    if (!collection || !request) return;
    let resolved;
    try {
      resolved = await workspace.resolveGrpcRequestContext(collection, request, {
        url,
        metadataText: metadata,
      });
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
        url: resolved.url || url,
        messageJson: body,
        metadata: resolved.metadata,
        timeoutMs: resolved.timeoutMs,
        compression: compressionRef.current,
        transport,
        verifyTls: request.settings.verifyTls,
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
    if (!collection || !request) return;
    let resolved;
    try {
      resolved = await workspace.resolveGrpcRequestContext(collection, request, {
        url,
        metadataText: metadata,
      });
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
          url: resolved.url || url,
          metadata: resolved.metadata,
          timeoutMs: resolved.timeoutMs,
          compression: compressionRef.current,
          transport,
          verifyTls: request.settings.verifyTls,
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
  const reflectedTarget =
    reflectionInfo?.target ??
    (schemaSourceName.startsWith('reflection · ')
      ? schemaSourceName.slice('reflection · '.length)
      : '');
  const reflectedServices = activeSchema?.services ?? [];
  const reflectedMethodCount = reflectedServices.reduce(
    (total, service) => total + service.methods.length,
    0,
  );
  const currentMethodPath = grpcMethodPathFromUrl(url);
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
        <Toggle
          checked={tls}
          onChange={setTls}
          label="TLS"
          disabled={!!call?.running}
        />
        <Toggle
          checked={verifyTls}
          onChange={setVerifyTls}
          label="Verify TLS"
          disabled={!!call?.running}
        />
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
          <div className="flex flex-wrap items-center gap-2">
            <Label>Schema</Label>
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--htk-text-secondary)]">
              {activeSchema
                ? schemaSourceName || 'schema.proto'
                : 'No schema loaded'}
            </span>
            <Button size="sm" onClick={() => setSchemaOpen(true)}>
              <FolderOpen size={12} /> {activeSchema ? 'Change' : 'Choose'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={reflecting || !!call?.running}
              onClick={() => void reflectSchema()}
              title="Fetch the .proto schema and services from gRPC server reflection"
            >
              {reflecting ? (
                <RefreshCw size={12} className="animate-spin" />
              ) : (
                <Download size={12} />
              )}
              {reflecting
                ? 'Reflecting…'
                : reflectedTarget
                  ? 'Refresh'
                  : 'Fetch schema'}
            </Button>
          </div>
          {!activeSchema ? (
            <Notice tone="warn">
              Load a .proto schema first; the composer needs the request message definition.
            </Notice>
          ) : (
            <div className="text-[11px] text-[var(--htk-text-tertiary)]">
              {activeSchema.userMessages.length} messages · schema-aware JSON
              {reflectedServices.length > 0
                ? ` · ${reflectedServices.length} services · ${reflectedMethodCount} methods`
                : ''}
            </div>
          )}
          {reflecting ? (
            <Notice tone="info">
              Fetching gRPC reflection schema from {url.trim() || 'the target'}…
            </Notice>
          ) : reflectionError ? (
            <Notice tone="danger">{reflectionError}</Notice>
          ) : reflectionInfo ? (
            <Notice tone="info">
              Reflected {reflectedServices.length} services · {reflectedMethodCount}{' '}
              methods from {reflectionInfo.target} ({reflectionInfo.version},{' '}
              {reflectionInfo.files} descriptor files)
            </Notice>
          ) : reflectedTarget ? (
            <Notice tone="info">
              Saved reflected schema from {reflectedTarget}. Use Refresh to fetch it
              again.
            </Notice>
          ) : null}
          {reflectedServices.length > 0 ? (
            <div>
              <div className="flex items-center gap-2">
                <Label className="flex-1">Services</Label>
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {reflectedServices.length} services · {reflectedMethodCount} methods
                </span>
              </div>
              <div className="mt-1 max-h-[150px] overflow-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
                {reflectedServices.map((service) => (
                  <div key={service.name}>
                    <div className="sticky top-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-1.5 py-1 font-mono text-[10px] text-[var(--htk-signal)]">
                      {service.name}
                    </div>
                    {service.methods.map((method) => {
                      const active =
                        currentMethodPath?.service === service.name &&
                        currentMethodPath?.method === method.name;
                      return (
                        <button
                          key={`${service.name}/${method.name}`}
                          type="button"
                          onClick={() => selectReflectedMethod(service, method)}
                          title={`${method.inputType} → ${method.outputType}`}
                          className={cn(
                            'flex w-full items-center gap-1.5 px-1.5 py-1 text-left font-mono text-[10px] outline-none',
                            active
                              ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                              : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
                          )}
                        >
                          <span className="min-w-0 flex-1 truncate">{method.name}</span>
                          <span className="shrink-0 uppercase text-[var(--htk-text-tertiary)]">
                            {streamingLabel(method)}
                          </span>
                          <span className="max-w-[150px] truncate text-[var(--htk-text-tertiary)]">
                            {activeSchema
                              ? `${shortTypeName(activeSchema, method.inputType)} → ${shortTypeName(
                                  activeSchema,
                                  method.outputType,
                                )}`
                              : ''}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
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
            <div className="mt-1 text-[10px] text-[var(--htk-text-tertiary)]">
              Resolved request headers and computed Auth (Bearer/Basic/API key/OAuth/
              JWT/AWS/…) are also sent to calls and reflection; metadata lines here
              override them (last duplicate wins).
            </div>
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
            {(
              [
                'auto',
                'h2',
                'h3',
                'h2c',
                'grpc-web',
                'grpc-web-text',
              ] as GrpcTransport[]
            ).map((item) => (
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
          <div className="space-y-1.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2">
            <div className="flex items-center gap-2">
              <Label className="flex-1">Reflection TLS / mTLS</Label>
              <span className="font-mono text-[9px] uppercase text-[var(--htk-text-tertiary)]">
                PEM, path or {'{{secret}}'}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-[78px] shrink-0 text-[10px] text-[var(--htk-text-tertiary)]">
                Root CA
              </span>
              <Input
                value={rootCa}
                onChange={setRootCa}
                placeholder="/path/ca.pem or -----BEGIN CERTIFICATE-----"
                className="h-6 flex-1 text-[10px]"
              />
              <Button
                size="xs"
                variant="quiet"
                onClick={() =>
                  void chooseTlsFile(setRootCa, [
                    { name: 'CA certificate', extensions: ['pem', 'crt', 'cer', 'txt'] },
                  ])
                }
                title="Choose root CA file (stores the path)"
              >
                <FolderOpen size={10} />
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-[78px] shrink-0 text-[10px] text-[var(--htk-text-tertiary)]">
                Client cert
              </span>
              <Input
                value={clientCert}
                onChange={setClientCert}
                placeholder="/path/client.pem or PEM"
                className="h-6 flex-1 text-[10px]"
              />
              <Button
                size="xs"
                variant="quiet"
                onClick={() =>
                  void chooseTlsFile(setClientCert, [
                    { name: 'Client certificate', extensions: ['pem', 'crt', 'cer', 'txt'] },
                  ])
                }
                title="Choose client certificate file (stores the path)"
              >
                <FolderOpen size={10} />
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-[78px] shrink-0 text-[10px] text-[var(--htk-text-tertiary)]">
                Client key
              </span>
              <Input
                type="password"
                value={clientKey}
                onChange={setClientKey}
                placeholder="/path/client.key or {{secret}}"
                className="h-6 flex-1 text-[10px]"
              />
              <Button
                size="xs"
                variant="quiet"
                onClick={() =>
                  void chooseTlsFile(setClientKey, [
                    { name: 'Client private key', extensions: ['pem', 'key', 'txt'] },
                  ])
                }
                title="Choose client private key file (stores only the path)"
              >
                <FolderOpen size={10} />
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-[78px] shrink-0 text-[10px] text-[var(--htk-text-tertiary)]">
                Server name
              </span>
              <Input
                value={serverName}
                onChange={setServerName}
                placeholder="TLS SNI / hostname override"
                className="h-6 flex-1 text-[10px]"
              />
            </div>
            <div className="text-[10px] text-[var(--htk-text-tertiary)]">
              Used for server reflection and mTLS checks; the private key is never
              logged, captured or sent as metadata. Prefer a file path or secret
              variable over pasting key material.
            </div>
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
          <div className="flex flex-wrap items-center gap-1.5">
            <Label>Deadline</Label>
            <Input
              value={timeoutText}
              onChange={setTimeoutText}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.currentTarget.blur();
                }
              }}
              onBlur={() => commitTimeout(timeoutText)}
              placeholder="60000"
              className="h-6 w-[90px] font-mono text-[11px]"
            />
            <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              ms · grpc-timeout: {formatGrpcTimeout(timeoutMs)}
            </span>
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
            auto prefers h3 then h2 over TLS · h2c is plaintext prior-knowledge ·
            grpc-web / grpc-web-text use HTTP/1.1 (unary + server streaming) · TLS
            toggle applies to reflection and bare host:port targets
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
                      {call.grpcStatus === 0
                        ? 'gRPC OK'
                        : `gRPC ${call.grpcStatus}${
                            grpcStatusName(call.grpcStatus)
                              ? ` ${grpcStatusName(call.grpcStatus)}`
                              : ''
                          }`}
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
                {call.grpcStatusDetails &&
                (call.grpcStatusDetails.details.length > 0 ||
                  call.grpcStatusDetails.message) ? (
                  <details className="mt-1.5 rounded border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2 py-1.5 text-[10px]">
                    <summary className="cursor-pointer font-mono uppercase text-[var(--htk-text-tertiary)]">
                      Status details
                      {call.grpcStatusDetails.code != null
                        ? ` · ${call.grpcStatusDetails.code}${
                            grpcStatusName(call.grpcStatusDetails.code)
                              ? ` ${grpcStatusName(call.grpcStatusDetails.code)}`
                              : ''
                          }`
                        : ''}
                    </summary>
                    {call.grpcStatusDetails.message ? (
                      <div className="mt-1 whitespace-pre-wrap break-words text-[var(--htk-text-secondary)]">
                        {call.grpcStatusDetails.message}
                      </div>
                    ) : null}
                    {call.grpcStatusDetails.details.map((detail, index) => {
                      const decoded = decodeGrpcStatusDetail(activeSchema, detail);
                      return (
                        <div key={index} className="mt-1.5">
                          <div className="font-mono text-[10px] text-[var(--htk-info)]">
                            {detail.typeUrl || decoded.typeName || 'detail'}
                          </div>
                          <pre className="htk-data mt-0.5 whitespace-pre-wrap break-all text-[10px] text-[var(--htk-text-secondary)]">
                            {decoded.decoded ?? detail.valueBase64}
                          </pre>
                        </div>
                      );
                    })}
                  </details>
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
                            {sent.byteCount} B · {sent.at - call.startedAt} ms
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
                            {message.compressed && message.wireSize !== message.size
                              ? ` (${message.wireSize} B wire)`
                              : ''}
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
