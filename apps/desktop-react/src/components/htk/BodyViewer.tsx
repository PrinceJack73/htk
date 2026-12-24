import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDownToLine,
  Binary,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  FileText,
  Sparkles,
} from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import {
  BODY_HEX_RENDER_LIMIT,
  BODY_JSON_TREE_LIMIT,
  BODY_MAX_GRPC_MESSAGES,
  BODY_MAX_JSON_CHILDREN,
  BODY_MAX_PARTS,
  BODY_MAX_PROTOBUF_DEPTH,
  BODY_MAX_PROTOBUF_FIELDS,
  BODY_MAX_SCALAR_CHARS,
  BODY_RAW_RENDER_LIMIT,
  bodyExtension,
  bytesToBase64,
  bytesToText,
  compactHex,
  decodeGrpcBody,
  decodeProtobuf,
  describeBytes,
  detectBodyKind,
  flattenJsonTree,
  hexDump,
  imageDimensions,
  inflateGrpcBody,
  isProbablyText,
  jsonCollectionSummary,
  jsonScalarValue,
  jsonTypeName,
  parseFormBody,
  parseMultipart,
  prettyJsonText,
  protobufWireTypeLabel,
  tryDecodeJson,
  unsignedDecimal,
  unsignedHex,
  type BodyKind,
  type GrpcBody,
  type ProtobufField,
} from '@/lib/body-content';
import { decodeBase64 } from '@/lib/format';
import {
  decodeProtoToString,
  protoShortName,
  type ProtoSchema,
} from '@/lib/capture-proto';
import { cn } from '@/lib/utils';

export interface BodyViewerProps {
  base64: string | null;
  loading?: boolean;
  error?: string | null;
  emptyLabel?: string;
  contentType?: string;
  /** grpc-encoding header value, used to inflate compressed gRPC messages. */
  contentEncoding?: string;
  /** Render JSON as a collapsible tree (default off for legacy callers). */
  jsonTree?: boolean;
  /** Optional save hook; when provided a Save button is shown. */
  onSave?: (base64: string, defaultName: string) => void | Promise<void>;
  /** Extra header toolbar actions rendered after Copy/Save. */
  headerActions?: ReactNode;
  /** Optional imported .proto schema used to decode protobuf/gRPC payloads. */
  protoSchema?: ProtoSchema | null;
  /** Root message name within protoSchema. */
  protoMessage?: string;
}

type ViewMode = 'pretty' | 'raw' | 'hex';

function kindLabel(kind: BodyKind): string {
  switch (kind) {
    case 'json':
      return 'json';
    case 'html':
      return 'html';
    case 'xml':
      return 'xml';
    case 'image':
      return 'image';
    case 'form':
      return 'form';
    case 'multipart':
      return 'multipart';
    case 'grpc':
      return 'grpc';
    case 'protobuf':
      return 'protobuf';
    case 'binary':
      return 'binary';
    case 'text':
      return 'text';
  }
}

function kindColor(kind: BodyKind): string {
  switch (kind) {
    case 'json':
    case 'form':
      return 'var(--htk-signal)';
    case 'html':
    case 'xml':
      return 'var(--htk-info)';
    case 'image':
    case 'multipart':
    case 'grpc':
    case 'protobuf':
      return 'var(--htk-warn)';
    case 'binary':
      return 'var(--htk-text-tertiary)';
    case 'text':
      return 'var(--htk-text-secondary)';
  }
}

function Tag({ label, color }: { label: string; color: string }) {
  return (
    <span
      className="inline-flex h-[18px] shrink-0 items-center rounded-[3px] px-1.5 font-mono text-[10px] font-medium leading-none"
      style={{
        color,
        backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)`,
        border: `1px solid color-mix(in srgb, ${color} 30%, transparent)`,
      }}
    >
      {label}
    </span>
  );
}

function Note({ children, tone = 'tertiary' }: { children: ReactNode; tone?: 'tertiary' | 'warn' | 'danger' }) {
  const color =
    tone === 'danger'
      ? 'var(--htk-danger)'
      : tone === 'warn'
        ? 'var(--htk-warn)'
        : 'var(--htk-text-tertiary)';
  return (
    <div
      className="mb-2 rounded-md border px-2 py-1.5 font-mono text-[11px] leading-4"
      style={{
        color,
        borderColor: `color-mix(in srgb, ${color} 28%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${color} 7%, transparent)`,
      }}
    >
      {children}
    </div>
  );
}

function HexPreview({ bytes, limit = 512 }: { bytes: Uint8Array; limit?: number }) {
  const shown = bytes.length > limit ? bytes.subarray(0, limit) : bytes;
  return (
    <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
      {hexDump(shown, limit)}
      {bytes.length > limit ? `\n… ${bytes.length - limit} more bytes` : ''}
    </pre>
  );
}

function JsonTree({ value }: { value: unknown }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['root']));
  useEffect(() => {
    setExpanded(new Set(['root']));
  }, [value]);
  const rows = useMemo(() => flattenJsonTree(value, expanded), [value, expanded]);
  const toggle = (id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3" role="tree" aria-label="JSON tree">
      {rows.map((row, index) => {
        if (row.kind === 'more') {
          return (
            <div
              key={`more-${index}`}
              className="htk-data py-0.5 text-[var(--htk-text-tertiary)]"
              style={{ paddingLeft: row.depth * 14 }}
            >
              … {row.hidden} more
            </div>
          );
        }
        if (row.kind === 'close') {
          return (
            <div
              key={`close-${index}`}
              className="htk-data py-0.5 text-[var(--htk-text-tertiary)]"
              style={{ paddingLeft: row.depth * 14 }}
            >
              {row.text}
            </div>
          );
        }
        const nodeValue = row.value;
        const isCollection = nodeValue !== null && typeof nodeValue === 'object';
        return (
          <div
            key={`${row.id}-${index}`}
            role="treeitem"
            aria-expanded={row.canExpand ? row.expanded : undefined}
            className={cn(
              'flex items-start gap-0 py-0.5',
              row.canExpand && 'cursor-pointer rounded hover:bg-[var(--htk-raised)]',
            )}
            style={{ paddingLeft: row.depth * 14 }}
            onClick={row.canExpand ? () => toggle(row.id) : undefined}
          >
            <span className="flex h-[18px] w-[14px] shrink-0 items-center justify-center text-[var(--htk-text-tertiary)]">
              {row.canExpand ? (
                row.expanded ? (
                  <ChevronDown size={11} />
                ) : (
                  <ChevronRight size={11} />
                )
              ) : null}
            </span>
            {row.label !== null ? (
              <span className="htk-data shrink-0 font-medium text-[var(--htk-info)]">
                {JSON.stringify(row.label)}
                <span className="text-[var(--htk-text-tertiary)]">: </span>
              </span>
            ) : null}
            {isCollection ? (
              <span className="htk-data min-w-0 flex-1 break-words text-[var(--htk-text-secondary)]">
                {jsonCollectionSummary(nodeValue, row.length, row.expanded)}
              </span>
            ) : (
              <span className="htk-data flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1 break-words">
                <span className="text-[var(--htk-text-primary)]">{jsonScalarValue(nodeValue)}</span>
                <span className="text-[var(--htk-text-tertiary)]">{jsonTypeName(nodeValue)}</span>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function WireFieldNode({ field }: { field: ProtobufField }) {
  const [expanded, setExpanded] = useState(false);
  const nested = field.message;
  const canExpand = Boolean(nested && nested.length > 0);
  let valueNode: ReactNode;
  if (field.varint !== undefined) {
    valueNode = (
      <span className="htk-data break-words text-[var(--htk-text-primary)]">
        {unsignedDecimal(field.varint, 64)}{' '}
        <span className="text-[var(--htk-text-tertiary)]">{unsignedHex(field.varint, 64)}</span>
      </span>
    );
  } else if (field.fixed !== undefined) {
    const bits = field.wireType === 1 ? 64 : 32;
    valueNode = (
      <span className="htk-data break-words text-[var(--htk-text-primary)]">
        {unsignedHex(field.fixed, bits)}{' '}
        <span className="text-[var(--htk-text-tertiary)]">{unsignedDecimal(field.fixed, bits)}</span>
      </span>
    );
  } else if (field.text !== undefined) {
    const clipped =
      field.text.length > BODY_MAX_SCALAR_CHARS
        ? `${field.text.slice(0, BODY_MAX_SCALAR_CHARS)}…`
        : field.text;
    valueNode = <span className="htk-data break-words text-[var(--htk-text-primary)]">{JSON.stringify(clipped)}</span>;
  } else if (field.message) {
    const count = field.message.length;
    valueNode = (
      <span className="htk-data text-[var(--htk-text-secondary)]">
        message · {count} {count === 1 ? 'field' : 'fields'}
        {field.truncated ? ' · truncated' : ''}
      </span>
    );
  } else {
    const bytes = field.bytes ?? new Uint8Array();
    valueNode = (
      <span className="htk-data break-all text-[var(--htk-text-secondary)]">
        {bytes.length === 0 ? '(empty)' : `${compactHex(bytes)}${field.truncated ? ' · truncated' : ''}`}
      </span>
    );
  }
  return (
    <div>
      <div
        className={cn(
          'flex items-start py-0.5 font-mono text-[11px] leading-4',
          canExpand && 'cursor-pointer rounded hover:bg-[var(--htk-raised)]',
        )}
        onClick={canExpand ? () => setExpanded((value) => !value) : undefined}
      >
        <span className="flex h-[16px] w-[14px] shrink-0 items-center justify-center text-[var(--htk-text-tertiary)]">
          {canExpand ? expanded ? <ChevronDown size={10} /> : <ChevronRight size={10} /> : null}
        </span>
        <span className="w-[72px] shrink-0 font-medium text-[var(--htk-info)]">field {field.number}</span>
        <span className="w-[118px] shrink-0 text-[var(--htk-text-tertiary)]">
          {protobufWireTypeLabel(field.wireType)} · wire {field.wireType}
        </span>
        <span className="min-w-0 flex-1">{valueNode}</span>
      </div>
      {canExpand && expanded && nested ? (
        <div className="pl-[14px]">
          <WireTree fields={nested} />
        </div>
      ) : null}
    </div>
  );
}

function WireTree({ fields }: { fields: ProtobufField[] }) {
  const shown = fields.length > BODY_MAX_JSON_CHILDREN ? fields.slice(0, BODY_MAX_JSON_CHILDREN) : fields;
  return (
    <div>
      {shown.map((field, index) => (
        <WireFieldNode key={`${field.number}-${index}`} field={field} />
      ))}
      {fields.length > shown.length ? (
        <div className="htk-data py-0.5 text-[var(--htk-text-tertiary)]">
          … {fields.length - shown.length} more fields
        </div>
      ) : null}
    </div>
  );
}

function WireFallback({ bytes }: { bytes: Uint8Array }) {
  const decoded = useMemo(
    () => decodeProtobuf(bytes, { maxDepth: BODY_MAX_PROTOBUF_DEPTH, maxFields: BODY_MAX_PROTOBUF_FIELDS }),
    [bytes],
  );
  if (decoded.fields.length === 0 || decoded.error) {
    return (
      <div>
        <Note tone="warn">
          {decoded.error
            ? `Malformed protobuf wire data: ${decoded.error}`
            : 'No protobuf fields decoded from this body.'}
        </Note>
        <HexPreview bytes={bytes} />
      </div>
    );
  }
  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <Tag label="wire" color="var(--htk-info)" />
        <span className="htk-data text-[var(--htk-text-secondary)]">
          {decoded.fields.length} {decoded.fields.length === 1 ? 'field' : 'fields'}
        </span>
        <span className="ml-auto htk-numeric text-[var(--htk-text-tertiary)]">
          {describeBytes(bytes.length)}
        </span>
      </div>
      <WireTree fields={decoded.fields} />
      {decoded.truncated ? (
        <div className="mt-2">
          <Note>Wire decoding stopped at the depth or field cap; deeper values are shown as raw bytes.</Note>
        </div>
      ) : null}
    </div>
  );
}

function ImagePreview({ bytes, base64, contentType }: { bytes: Uint8Array; base64: string; contentType: string }) {
  const [failed, setFailed] = useState(false);
  const dimensions = useMemo(() => imageDimensions(bytes), [bytes]);
  const mime = contentType.split(';')[0].trim() || 'image/png';
  return (
    <div className="overflow-auto p-3">
      <div className="mb-2 flex items-center gap-2">
        {dimensions ? (
          <span className="htk-numeric text-[var(--htk-text-secondary)]">
            {dimensions.width} × {dimensions.height} px
          </span>
        ) : null}
        <span className="htk-numeric text-[var(--htk-text-tertiary)]">{describeBytes(bytes.length)}</span>
      </div>
      <div className="inline-block max-w-full rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2">
        {failed ? (
          <div className="htk-data text-[11px] text-[var(--htk-text-tertiary)]">
            Preview unavailable for this image format.
          </div>
        ) : (
          <img
            src={`data:${mime};base64,${base64}`}
            alt="Response body preview"
            className="max-h-[320px] max-w-full object-contain"
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>
  );
}

function FormTable({ body }: { body: string }) {
  const pairs = useMemo(() => parseFormBody(body), [body]);
  if (pairs.length === 0) {
    return <div className="p-3 htk-data text-[var(--htk-text-tertiary)]">Empty form body</div>;
  }
  return (
    <div className="overflow-auto p-3">
      <div className="overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
        <div className="grid grid-cols-[minmax(140px,32%)_1fr] border-b border-[var(--htk-hairline)] px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          <span>Key</span>
          <span>Value</span>
        </div>
        {pairs.map(([key, value], index) => (
          <div
            key={`${key}-${index}`}
            className="grid grid-cols-[minmax(140px,32%)_1fr] gap-3 border-b border-[var(--htk-hairline)] px-3 py-1.5 last:border-b-0"
          >
            <span className="htk-data break-all text-[var(--htk-info)]">{key || '(empty)'}</span>
            <span className="htk-data break-all text-[var(--htk-text-primary)]">{value || '(empty)'}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function MultipartView({
  contentType,
  bytes,
}: {
  contentType: string;
  bytes: Uint8Array;
}) {
  const parts = useMemo(() => parseMultipart(contentType, bytes), [contentType, bytes]);
  if (parts.length === 0) {
    return (
      <div className="overflow-auto p-3">
        <Note tone="warn">No multipart parts found. Check the boundary in the content type.</Note>
        <HexPreview bytes={bytes} />
      </div>
    );
  }
  const shown = parts.slice(0, BODY_MAX_PARTS);
  return (
    <div className="overflow-auto p-3">
      {shown.map((part, index) => {
        const partKind = detectBodyKind(part.contentType ?? '', part.body);
        const previewLimit = 8 * 1024;
        const partBytes = part.body.length > previewLimit ? part.body.subarray(0, previewLimit) : part.body;
        return (
          <div
            key={`${part.name}-${index}`}
            className="mb-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] last:mb-0"
          >
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-2">
              <span className="font-mono text-[11px] font-medium text-[var(--htk-text-primary)]">
                Part {index + 1}
              </span>
              {part.name ? (
                <span className="htk-data text-[var(--htk-info)]">name={part.name}</span>
              ) : null}
              {part.filename ? (
                <span className="htk-data break-all text-[var(--htk-text-secondary)]">
                  filename={part.filename}
                </span>
              ) : null}
              {part.contentType ? (
                <span className="htk-data text-[var(--htk-text-tertiary)]">{part.contentType}</span>
              ) : null}
              <span className="ml-auto htk-numeric text-[var(--htk-text-tertiary)]">
                {describeBytes(part.body.length)}
              </span>
            </div>
            <div className="p-2">
              {partKind === 'image' && part.body.length > 0 ? (
                <img
                  src={`data:${(part.contentType ?? 'image/png').split(';')[0]};base64,${bytesToBase64(part.body)}`}
                  alt={part.name || part.filename || 'part preview'}
                  className="max-h-[180px] max-w-full object-contain"
                />
              ) : partKind === 'binary' ? (
                <HexPreview bytes={partBytes} limit={256} />
              ) : (
                <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
                  {bytesToText(partBytes)}
                  {part.body.length > previewLimit ? `\n… ${part.body.length - previewLimit} more bytes` : ''}
                </pre>
              )}
            </div>
            {Object.keys(part.headers).length > 0 ? (
              <details className="border-t border-[var(--htk-hairline)] px-3 py-1.5">
                <summary className="cursor-pointer text-[10px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                  Part headers ({Object.keys(part.headers).length})
                </summary>
                <div className="mt-1 space-y-0.5">
                  {Object.entries(part.headers).map(([name, value]) => (
                    <div key={name} className="htk-data break-all text-[11px] text-[var(--htk-text-secondary)]">
                      <span className="text-[var(--htk-info)]">{name}</span>: {value}
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
          </div>
        );
      })}
      {parts.length > shown.length ? (
        <Note>Showing {shown.length} of {parts.length} parts. Copy and Save use the full body.</Note>
      ) : null}
    </div>
  );
}

function GrpcView({
  body,
  protoSchema,
  protoMessage,
}: {
  body: GrpcBody;
  protoSchema?: ProtoSchema | null;
  protoMessage?: string;
}) {
  const messages = body.messages.slice(0, BODY_MAX_GRPC_MESSAGES);
  const renderPayload = (payload: Uint8Array) => {
    if (protoSchema && protoMessage) {
      try {
        const transcript = decodeProtoToString(protoSchema, protoMessage, payload);
        return (
          <div>
            <div className="mb-1 flex items-center gap-2">
              <Tag label="proto" color="var(--htk-signal)" />
              <span className="htk-data text-[11px] text-[var(--htk-text-secondary)]">
                {protoShortName(protoSchema, protoMessage)}
              </span>
            </div>
            <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
              {transcript || `(empty ${protoShortName(protoSchema, protoMessage)})`}
            </pre>
          </div>
        );
      } catch (err) {
        return (
          <div>
            <Note tone="warn">
              Could not decode as {protoShortName(protoSchema, protoMessage)}:{' '}
              {err instanceof Error ? err.message : String(err)}
            </Note>
            {isProbablyText(payload) && payload.length > 0 ? (
              <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
                {bytesToText(payload)}
              </pre>
            ) : (
              <WireFallback bytes={payload} />
            )}
          </div>
        );
      }
    }
    if (isProbablyText(payload) && payload.length > 0) {
      const text = bytesToText(payload);
      const json = prettyJsonText(text);
      return (
        <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
          {json ?? text}
        </pre>
      );
    }
    return <WireFallback bytes={payload} />;
  };
  return (
    <div className="overflow-auto p-3">
      {body.textEncoded ? (
        <Note>gRPC-Web text · base64 decoded · {describeBytes(body.messages.reduce((n, m) => n + m.payload.length, 0))} encoded</Note>
      ) : null}
      {body.decompressed ? (
        <Note>Compressed messages decompressed · grpc-encoding: {body.encoding}</Note>
      ) : null}
      {body.compressionError ? <Note tone="warn">{body.compressionError}</Note> : null}
      {body.error ? <Note tone="danger">{body.error}</Note> : null}
      {messages.length === 0 && Object.keys(body.trailers).length === 0 ? (
        <Note>
          {body.messages.length === 0
            ? 'No complete gRPC messages in this body.'
            : 'No complete gRPC messages decoded.'}
        </Note>
      ) : null}
      {messages.map((message, index) => (
        <div
          key={index}
          className="mb-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] last:mb-0"
        >
          <div className="flex flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-1.5">
            <span className="font-mono text-[11px] font-medium text-[var(--htk-text-primary)]">
              Message {index + 1}
            </span>
            {message.compressed ? (
              <Tag label={message.decompressed ? 'decompressed' : 'compressed'} color="var(--htk-warn)" />
            ) : null}
            <span className="ml-auto htk-numeric text-[var(--htk-text-tertiary)]">
              {describeBytes(message.payload.length)}
            </span>
          </div>
          <div className="p-2">
            {message.decompressionError ? (
              <>
                <Note tone="warn">{message.decompressionError}</Note>
                <HexPreview bytes={message.payload} limit={256} />
              </>
            ) : message.compressed && !message.decompressed && body.encoding && body.encoding !== 'identity' ? (
              <>
                <Note tone="warn">Compressed payload (grpc-encoding: {body.encoding}); showing raw bytes.</Note>
                <HexPreview bytes={message.payload} limit={256} />
              </>
            ) : renderPayload(message.payload)}
          </div>
        </div>
      ))}
      {body.messages.length > messages.length ? (
        <Note>Showing {messages.length} of {body.messages.length} messages. Copy and Save use the full body.</Note>
      ) : null}
      {body.trailingBytes > 0 ? (
        <Note tone="warn">
          Ignored {body.trailingBytes} trailing {body.trailingBytes === 1 ? 'byte' : 'bytes'}: the last gRPC frame is incomplete.
        </Note>
      ) : null}
      {Object.keys(body.trailers).length > 0 ? (
        <div className="mt-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
          <div className="border-b border-[var(--htk-hairline)] px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Trailer frame
          </div>
          <div className="divide-y divide-[var(--htk-hairline)]">
            {Object.entries(body.trailers).map(([name, value]) => (
              <div key={name} className="grid grid-cols-[minmax(120px,32%)_1fr] gap-3 px-3 py-1.5">
                <span className="htk-data break-all text-[var(--htk-info)]">{name}</span>
                <span className="htk-data break-all text-[var(--htk-text-primary)]">{value}</span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="mt-3 htk-data text-[11px] text-[var(--htk-text-tertiary)]">
          {body.web
            ? 'No trailer frame in the body. gRPC-Web trailers are usually in the response headers/trailers — see the Headers tab.'
            : 'gRPC trailers are not part of the captured body — see the response trailers in the Headers tab.'}
        </div>
      )}
    </div>
  );
}

export function BodyViewer({
  base64,
  loading = false,
  error = null,
  emptyLabel = 'No body',
  contentType = '',
  contentEncoding = '',
  jsonTree = false,
  onSave,
  headerActions,
  protoSchema = null,
  protoMessage = '',
}: BodyViewerProps) {
  const [mode, setMode] = useState<ViewMode>('pretty');
  const [markupPreview, setMarkupPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [grpcState, setGrpcState] = useState<GrpcBody | null>(null);
  const copiedTimer = useRef<number | null>(null);

  const decoded = useMemo(() => {
    if (!base64) return null;
    const bytes = decodeBase64(base64);
    const kind = detectBodyKind(contentType, bytes);
    const clippedRaw = bytes.length > BODY_RAW_RENDER_LIMIT;
    const rawText = bytesToText(clippedRaw ? bytes.subarray(0, BODY_RAW_RENDER_LIMIT) : bytes);
    return {
      bytes,
      kind,
      text: rawText,
      clippedRaw,
      hex: hexDump(bytes, BODY_HEX_RENDER_LIMIT),
      binary: !isProbablyText(bytes),
    };
  }, [base64, contentType]);

  useEffect(() => {
    setMarkupPreview(false);
    setSaveError(null);
    setCopied(false);
  }, [base64, contentType, contentEncoding]);

  // Decode + inflate gRPC bodies asynchronously (gzip/deflate support).
  useEffect(() => {
    if (!decoded || decoded.kind !== 'grpc') {
      setGrpcState(null);
      return;
    }
    let cancelled = false;
    const initial = decodeGrpcBody(contentType, decoded.bytes, { encoding: contentEncoding || null });
    if (
      (initial.encoding === 'gzip' || initial.encoding === 'deflate') &&
      initial.messages.some((message) => message.compressed) &&
      !initial.compressionError
    ) {
      void inflateGrpcBody(initial).then((inflated) => {
        if (!cancelled) setGrpcState(inflated);
      });
    } else {
      setGrpcState(initial);
    }
    return () => {
      cancelled = true;
    };
  }, [decoded, contentType, contentEncoding]);

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  const kind = decoded?.kind ?? 'text';

  const jsonParsed = useMemo(
    () =>
      kind === 'json' && decoded && decoded.bytes.length <= BODY_JSON_TREE_LIMIT
        ? tryDecodeJson(decoded.text)
        : null,
    [decoded, kind],
  );

  const copyBody = useCallback(async () => {
    if (!base64) return;
    const bytes = decodeBase64(base64);
    const kindNow = detectBodyKind(contentType, bytes);
    let copyText = '';
    if (mode === 'hex') {
      copyText = hexDump(bytes, bytes.length);
    } else if (mode === 'raw') {
      copyText = bytesToText(bytes);
    } else {
      switch (kindNow) {
        case 'json': {
          const parsed = tryDecodeJson(bytesToText(bytes));
          copyText = parsed.valid ? JSON.stringify(parsed.value, null, 2) : bytesToText(bytes);
          break;
        }
        case 'text':
        case 'html':
        case 'xml':
        case 'form':
          copyText = bytesToText(bytes);
          break;
        case 'protobuf':
          copyText = isProbablyText(bytes) ? bytesToText(bytes) : hexDump(bytes, bytes.length);
          break;
        default:
          copyText = hexDump(bytes, bytes.length);
          break;
      }
    }
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard failures are rare; leave the button unlabelled as copied.
    }
  }, [base64, contentType, mode]);

  const saveBody = useCallback(async () => {
    if (!base64 || !onSave) return;
    setSaveError(null);
    const bytes = decodeBase64(base64);
    const detected = detectBodyKind(contentType, bytes);
    const name = `body-${Date.now()}.${bodyExtension(detected, contentType)}`;
    try {
      await onSave(base64, name);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  }, [base64, contentType, onSave]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--htk-canvas)] text-[12px] text-[var(--htk-text-tertiary)]">
        Loading body…
      </div>
    );
  }
  if (error) {
    return (
      <div className="m-3 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] p-3 text-[12px] text-[var(--htk-danger)]">
        {error}
      </div>
    );
  }
  if (!base64 || !decoded) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--htk-canvas)] text-[12px] text-[var(--htk-text-tertiary)]">
        {emptyLabel}
      </div>
    );
  }

  const jsonLimited = kind === 'json' && decoded.bytes.length > BODY_JSON_TREE_LIMIT;
  const jsonInvalid = kind === 'json' && !jsonLimited && jsonParsed && !jsonParsed.valid;

  const renderPretty = () => {
    if (decoded.bytes.length === 0) {
      return (
        <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
          Empty body
        </div>
      );
    }
    switch (kind) {
      case 'json': {
        if (jsonTree && jsonParsed?.valid) {
          return <JsonTree value={jsonParsed.value} />;
        }
        if (jsonLimited) {
          return (
            <div className="h-full overflow-auto p-3">
              <Note tone="warn">
                JSON tree limited to {describeBytes(BODY_JSON_TREE_LIMIT)} of {describeBytes(decoded.bytes.length)}.
                Showing plain text; Copy and Save use the full body.
              </Note>
              <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
                {decoded.text}
              </pre>
            </div>
          );
        }
        if (jsonInvalid) {
          return (
            <div className="h-full overflow-auto p-3">
              <Note tone="warn">Not valid JSON. Showing the raw text instead.</Note>
              <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
                {decoded.text}
              </pre>
            </div>
          );
        }
        const pretty = prettyJsonText(decoded.text) ?? decoded.text;
        return (
          <pre className="htk-data m-0 h-full overflow-auto whitespace-pre-wrap break-words p-3 text-[var(--htk-text-primary)]">
            {pretty}
          </pre>
        );
      }
      case 'html':
      case 'xml': {
        if (markupPreview) {
          return (
            <iframe
              title="Body preview"
              sandbox=""
              srcDoc={decoded.text}
              className="h-full w-full border-0 bg-white"
            />
          );
        }
        return (
          <pre className="htk-data m-0 h-full overflow-auto whitespace-pre-wrap break-words p-3 text-[var(--htk-text-primary)]">
            {decoded.text}
          </pre>
        );
      }
      case 'text':
        return (
          <div className="h-full overflow-auto p-3">
            {decoded.clippedRaw ? (
              <Note tone="warn">
                Showing the first {describeBytes(BODY_RAW_RENDER_LIMIT)} of {describeBytes(decoded.bytes.length)}.
                Copy and Save use the full body.
              </Note>
            ) : null}
            <pre className="htk-data m-0 whitespace-pre-wrap break-words leading-[1.5] text-[var(--htk-text-primary)]">
              {decoded.text}
            </pre>
          </div>
        );
      case 'image':
        return <ImagePreview bytes={decoded.bytes} base64={base64} contentType={contentType} />;
      case 'form':
        return <FormTable body={bytesToText(decoded.bytes)} />;
      case 'multipart':
        return <MultipartView contentType={contentType} bytes={decoded.bytes} />;
      case 'grpc':
        return grpcState ? (
          <GrpcView body={grpcState} protoSchema={protoSchema} protoMessage={protoMessage} />
        ) : (
          <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
            Decoding gRPC…
          </div>
        );
      case 'protobuf':
        if (protoSchema && protoMessage && !isProbablyText(decoded.bytes)) {
          try {
            const transcript = decodeProtoToString(protoSchema, protoMessage, decoded.bytes);
            return (
              <div className="h-full overflow-auto p-3">
                <div className="mb-2 flex items-center gap-2">
                  <Tag label="proto" color="var(--htk-signal)" />
                  <span className="htk-data text-[11px] text-[var(--htk-text-secondary)]">
                    {protoShortName(protoSchema, protoMessage)}
                  </span>
                  <span className="ml-auto htk-numeric text-[var(--htk-text-tertiary)]">
                    {describeBytes(decoded.bytes.length)}
                  </span>
                </div>
                <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2">
                  <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
                    {transcript || `(empty ${protoShortName(protoSchema, protoMessage)})`}
                  </pre>
                </div>
              </div>
            );
          } catch (err) {
            return (
              <div className="h-full overflow-auto p-3">
                <Note tone="warn">
                  Could not decode as {protoShortName(protoSchema, protoMessage)}:{' '}
                  {err instanceof Error ? err.message : String(err)}
                </Note>
                <WireFallback bytes={decoded.bytes} />
              </div>
            );
          }
        }
        if (isProbablyText(decoded.bytes)) {
          const text = bytesToText(decoded.bytes);
          const parsed = tryDecodeJson(text);
          if (parsed.valid && jsonTree) return <JsonTree value={parsed.value} />;
          return (
            <pre className="htk-data m-0 h-full overflow-auto whitespace-pre-wrap break-words p-3 text-[var(--htk-text-primary)]">
              {text}
            </pre>
          );
        }
        return (
          <div className="h-full overflow-auto p-3">
            <WireFallback bytes={decoded.bytes} />
          </div>
        );
      case 'binary':
        return (
          <div className="h-full overflow-auto p-3">
            <div className="mb-2 font-mono text-[12px] text-[var(--htk-text-secondary)]">
              Binary body · {describeBytes(decoded.bytes.length)}
            </div>
            <HexPreview bytes={decoded.bytes} limit={256} />
          </div>
        );
    }
  };

  const renderRaw = () => (
    <div className="h-full overflow-auto p-3">
      {decoded.clippedRaw ? (
        <Note tone="warn">
          Showing the first {describeBytes(BODY_RAW_RENDER_LIMIT)} of {describeBytes(decoded.bytes.length)}.
          Copy and Save use the full body.
        </Note>
      ) : null}
      <pre className="htk-data m-0 whitespace-pre-wrap break-words leading-[1.45] text-[var(--htk-text-primary)]">
        {decoded.text}
      </pre>
    </div>
  );

  const renderHex = () => (
    <div className="h-full overflow-auto p-3">
      {decoded.bytes.length > BODY_HEX_RENDER_LIMIT ? (
        <Note tone="warn">
          Hex view limited to {describeBytes(BODY_HEX_RENDER_LIMIT)} of {describeBytes(decoded.bytes.length)}.
          Copy and Save use the full body.
        </Note>
      ) : null}
      <pre className="htk-data m-0 whitespace-pre-wrap break-words leading-[1.45] text-[var(--htk-text-primary)]">
        {decoded.hex}
      </pre>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--htk-canvas)]">
      <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        <div className="flex items-center gap-2">
          <Tag label={kindLabel(kind)} color={kindColor(kind)} />
          <span
            className="htk-data min-w-0 flex-1 truncate text-[var(--htk-text-secondary)]"
            title={contentType || 'no content type'}
          >
            {contentType.trim() || 'no content type'}
          </span>
          <span className="htk-numeric shrink-0 text-[var(--htk-text-tertiary)]">
            {describeBytes(decoded.bytes.length)}
          </span>
        </div>
        <div className="mt-2 flex min-w-0 items-center gap-1">
          <Tabs
            value={mode}
            onValueChange={(value) => setMode(value as ViewMode)}
            variant="underline"
            icons="selected"
            className="inline-flex min-w-0 max-w-full"
          >
            <TabsList
              className="border-b border-[var(--htk-hairline)] bg-transparent px-0"
              wrapperClassName="shrink-0"
            >
              {(['pretty', 'raw', 'hex'] as ViewMode[]).map((item) => (
                <TabsTrigger
                  key={item}
                  value={item}
                  icon={item === 'pretty' ? <Sparkles size={11} /> : item === 'raw' ? <FileText size={11} /> : <Binary size={11} />}
                  className="h-7 min-h-0 px-1.5 pb-0 pt-0 font-mono text-[10px] font-medium capitalize"
                >
                  {item}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {mode === 'pretty' && (kind === 'html' || kind === 'xml') ? (
            <Tabs
              value={markupPreview ? 'preview' : 'source'}
              onValueChange={(value) => setMarkupPreview(value === 'preview')}
              variant="underline"
              icons="selected"
              className="ml-1 inline-flex min-w-0 max-w-full"
            >
              <TabsList
                className="border-b border-[var(--htk-hairline)] bg-transparent px-0"
                wrapperClassName="shrink-0"
              >
                <TabsTrigger
                  value="source"
                  icon={<Code2 size={11} />}
                  className="h-7 min-h-0 px-1.5 pb-0 pt-0 font-mono text-[10px]"
                >
                  Source
                </TabsTrigger>
                <TabsTrigger
                  value="preview"
                  icon={<Eye size={11} />}
                  className="h-7 min-h-0 px-1.5 pb-0 pt-0 font-mono text-[10px]"
                >
                  Preview
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {copied ? (
              <span className="font-mono text-[10px] text-[var(--htk-signal)]">Copied</span>
            ) : null}
            <button
              type="button"
              onClick={() => void copyBody()}
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            >
              <Copy size={11} />
              Copy
            </button>
            {onSave ? (
              <button
                type="button"
                onClick={() => void saveBody()}
                className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
              >
                <ArrowDownToLine size={11} />
                Save
              </button>
            ) : null}
            {headerActions}
          </div>
        </div>
        {saveError ? (
          <div className="mt-1 truncate font-mono text-[10px] text-[var(--htk-danger)]">{saveError}</div>
        ) : null}
      </div>
      <div className="min-h-0 flex-1">
        {mode === 'pretty' ? renderPretty() : mode === 'raw' ? renderRaw() : renderHex()}
      </div>
    </div>
  );
}
