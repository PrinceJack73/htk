import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDownToLine,
  ChevronDown,
  ChevronRight,
  ListFilter,
  Search,
  WrapText,
  X,
} from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { CopyButton } from '@/components/motion/copy-button';
import { SelectMenu } from '@/components/htk/SelectMenu';
import { MarkdownPreview } from '@/components/htk/MarkdownPreview';
import {
  BASE64_ROW_CHARS,
  BODY_MAX_GRPC_MESSAGES,
  BODY_MAX_JSON_CHILDREN,
  BODY_MAX_PARTS,
  BODY_MAX_PROTOBUF_DEPTH,
  BODY_MAX_PROTOBUF_FIELDS,
  BODY_MAX_SCALAR_CHARS,
  BODY_RAW_RENDER_LIMIT,
  base64RowCount,
  base64RowText,
  bodyExtension,
  bytesToBase64,
  bytesToText,
  collectJsonTreeExpansion,
  compactHex,
  computeVirtualRowWindow,
  countHexSearchMatches,
  createJsonTreeModel,
  decodeGrpcBody,
  decodeProtobuf,
  describeBytes,
  detectBodyKind,
  formatHexRow,
  hexDump,
  hexRowCount,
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
  type JsonTreeRow,
  type ProtobufField,
} from '@/lib/body-content';
import { decodeBase64 } from '@/lib/format';
import {
  decodeProtoToString,
  protoShortName,
  type ProtoSchema,
} from '@/lib/capture-proto';
import { cn } from '@/lib/utils';
import {
  RESPONSE_TEXT_FORMATS,
  RESPONSE_TEXT_FORMAT_LABELS,
  RESPONSE_TEXT_FORMAT_MAX_CHARS,
  RESPONSE_TEXT_SAFETY_MAX_CHARS,
  SYNTAX_TOKEN_COLORS,
  computeVirtualLineWindow,
  countSearchMatches,
  createResponseTextLineSource,
  detectResponseTextFormat,
  formatResponseText,
  type ResponseTextFormat,
  type SyntaxTokenKind,
} from '@/lib/response-view';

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

type ViewMode = 'pretty' | 'raw' | 'base64' | 'hex';

function HighlightedText({
  text,
  query,
}: {
  text: string;
  query: string;
}) {
  const needle = query.trim();
  const display = text;
  if (!needle) return <>{display}</>;
  const lower = display.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let index = 0;
  while (cursor <= display.length) {
    const found = lower.indexOf(lowerNeedle, cursor);
    if (found < 0) break;
    if (found > cursor) parts.push(display.slice(cursor, found));
    parts.push(
      <mark
        key={index++}
        className="rounded-[2px] bg-[color-mix(in_srgb,var(--htk-signal)_38%,transparent)] px-0 text-[var(--htk-text-primary)]"
      >
        {display.slice(found, found + needle.length)}
      </mark>,
    );
    cursor = found + Math.max(1, needle.length);
  }
  if (cursor < display.length) parts.push(display.slice(cursor));
  return <>{parts}</>;
}

function syntaxTokenClassName(kind: SyntaxTokenKind): string | undefined {
  switch (kind) {
    case 'comment':
    case 'emphasis':
      return 'italic';
    case 'heading':
      return 'font-semibold';
    case 'link':
      return 'underline underline-offset-2';
    default:
      return undefined;
  }
}

function ResponseTextBlock({
  text,
  leading,
  format,
  query,
  filter,
  wrapClass,
}: {
  text: string;
  leading?: ReactNode;
  format: ResponseTextFormat | null;
  query: string;
  filter: boolean;
  wrapClass: string;
}) {
  const source = useMemo(
    () => createResponseTextLineSource(text, format ?? 'text', query, filter),
    [text, format, query, filter],
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lineCount = source?.lineCount ?? 0;
  const virtualizer = useVirtualizer({
    count: lineCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 20,
    overscan: 20,
  });
  // Warm the visible window using the pure windowing helper so even the first
  // paint tokenizes a bounded set of lines around the viewport.
  useEffect(() => {
    if (!source || source.lineCount === 0) return;
    const element = scrollRef.current;
    const window = computeVirtualLineWindow({
      lineCount: source.lineCount,
      scrollTop: element?.scrollTop ?? 0,
      viewportHeight: element?.clientHeight || 600,
      estimatedLineHeight: 20,
      overscan: 20,
    });
    for (let index = window.startIndex; index < window.endIndex; index += 1) {
      source.lineTokens(index);
    }
  }, [source]);
  const maxLineNumber =
    source && source.lineCount > 0
      ? source.lineNumber(source.lineCount - 1)
      : 1;
  const lineDigits = Math.max(2, String(Math.max(1, maxLineNumber)).length);
  return (
    <div className="flex h-full min-h-0 flex-col">
      {leading ? <div className="shrink-0 p-3 pb-0">{leading}</div> : null}
      {source && lineCount > 0 ? (
        <div
          ref={scrollRef}
          className="min-h-0 flex-1 overflow-auto py-3"
          aria-label={`${format ?? 'text'} text`}
        >
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              position: 'relative',
              minWidth: '100%',
            }}
          >
            {virtualizer.getVirtualItems().map((virtualLine) => {
              const index = virtualLine.index;
              const tokens = source.lineTokens(index);
              return (
                <div
                  key={virtualLine.key}
                  data-index={virtualLine.index}
                  ref={virtualizer.measureElement}
                  className="group flex min-w-full items-start hover:bg-[var(--htk-raised)]"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualLine.start}px)`,
                  }}
                >
                  <span
                    className="sticky left-0 z-[1] shrink-0 select-none bg-[var(--htk-canvas)] pr-2 text-right font-mono text-[11px] leading-[19.5px] tabular-nums text-[var(--htk-text-tertiary)] group-hover:bg-[var(--htk-raised)]"
                    style={{ width: `calc(${lineDigits}ch + 14px)` }}
                  >
                    {source.lineNumber ? source.lineNumber(index) : index + 1}
                  </span>
                  <div
                    className={cn(
                      'htk-data min-h-[19.5px] min-w-0 flex-1 pl-2 pr-3 leading-[1.5] text-[var(--htk-text-primary)]',
                      wrapClass,
                    )}
                  >
                    {tokens.map((token, tokenIndex) => {
                      const className = syntaxTokenClassName(token.kind);
                      const style = { color: SYNTAX_TOKEN_COLORS[token.kind] };
                      if (token.matched) {
                        return (
                          <mark
                            key={tokenIndex}
                            className="rounded-[2px] bg-[color-mix(in_srgb,var(--htk-signal)_38%,transparent)] px-0"
                            style={style}
                          >
                            {token.text}
                          </mark>
                        );
                      }
                      return (
                        <span key={tokenIndex} className={className} style={style}>
                          {token.text}
                        </span>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : source ? (
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <pre className="htk-data m-0 text-[var(--htk-text-tertiary)]">
            {filter && query.trim() ? 'No lines match this filter.' : ''}
          </pre>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <Note tone="warn">
            This text is too large to highlight interactively (
            {describeBytes(text.length)} exceeds the{' '}
            {describeBytes(RESPONSE_TEXT_SAFETY_MAX_CHARS)} memory safety
            limit). Copy and Save still include the full body.
          </Note>
        </div>
      )}
    </div>
  );
}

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

function jsonScalarTone(value: unknown): string {
  if (value === null) return 'var(--htk-text-tertiary)';
  if (typeof value === 'string') return 'var(--htk-signal)';
  if (typeof value === 'number' || typeof value === 'bigint') return 'var(--htk-warn)';
  if (typeof value === 'boolean') return 'var(--htk-method-patch)';
  return 'var(--htk-text-primary)';
}

const FIXED_ROW_HEIGHT = 20;

function FixedHeightVirtualRows({
  rowCount,
  ariaLabel,
  query,
  renderText,
}: {
  rowCount: number;
  ariaLabel: string;
  query: string;
  renderText: (index: number) => string;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => setViewportHeight(element.clientHeight || 600);
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  const rowWindow = computeVirtualRowWindow({
    rowCount,
    rowHeight: FIXED_ROW_HEIGHT,
    scrollTop,
    viewportHeight,
    overscan: 24,
  });
  const lineDigits = Math.max(2, String(Math.max(1, rowCount)).length);
  const rows: ReactNode[] = [];
  for (let index = rowWindow.startIndex; index < rowWindow.endIndex; index += 1) {
    const text = renderText(index);
    rows.push(
      <div
        key={index}
        data-index={index}
        className="group flex min-w-full items-start hover:bg-[var(--htk-raised)]"
        style={{
          position: 'absolute',
          top: `${(index - rowWindow.startIndex) * FIXED_ROW_HEIGHT}px`,
          left: 0,
          width: 'max-content',
          minWidth: '100%',
          height: `${FIXED_ROW_HEIGHT}px`,
        }}
      >
        <span
          className="sticky left-0 z-[1] flex h-5 shrink-0 select-none items-center justify-end bg-[var(--htk-canvas)] pr-2 text-right font-mono text-[11px] leading-[19.5px] tabular-nums text-[var(--htk-text-tertiary)] group-hover:bg-[var(--htk-raised)]"
          style={{ width: `calc(${lineDigits}ch + 14px)` }}
        >
          {index + 1}
        </span>
        <div className="htk-data min-w-0 flex-1 whitespace-pre pl-2 pr-3 leading-[20px] text-[var(--htk-text-primary)]">
          <HighlightedText text={text} query={query} />
        </div>
      </div>,
    );
  }
  return (
    <div
      ref={scrollRef}
      className="h-full min-h-0 overflow-auto py-3"
      aria-label={ariaLabel}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
    >
      <div
        style={{
          height: `${rowWindow.totalHeight}px`,
          position: 'relative',
          minWidth: '100%',
        }}
      >
        <div
          style={{
            position: 'absolute',
            top: `${rowWindow.offsetY}px`,
            left: 0,
            minWidth: '100%',
            height: `${Math.max(0, rowWindow.endIndex - rowWindow.startIndex) * FIXED_ROW_HEIGHT}px`,
          }}
        >
          {rows}
        </div>
      </div>
    </div>
  );
}

function HexView({ bytes, query }: { bytes: Uint8Array; query: string }) {
  const rowCount = hexRowCount(bytes.length);
  if (rowCount === 0) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
        Empty body
      </div>
    );
  }
  return (
    <FixedHeightVirtualRows
      rowCount={rowCount}
      ariaLabel="Hex view"
      renderText={(index) => formatHexRow(bytes, index)}
      query={query}
    />
  );
}

function Base64View({ base64, query }: { base64: string; query: string }) {
  const rowCount = base64RowCount(base64.length, BASE64_ROW_CHARS);
  if (rowCount === 0) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
        Empty body
      </div>
    );
  }
  return (
    <FixedHeightVirtualRows
      rowCount={rowCount}
      ariaLabel="Base64 view"
      renderText={(index) => base64RowText(base64, index, BASE64_ROW_CHARS)}
      query={query}
    />
  );
}

function JsonTree({ value }: { value: unknown }) {
  const initialExpansion = useMemo(() => collectJsonTreeExpansion(value), [value]);
  const model = useMemo(
    () => createJsonTreeModel(value, initialExpansion.ids),
    [value, initialExpansion],
  );
  const [, setVersion] = useState(0);
  const rerender = () => setVersion((version) => version + 1);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rowCount = model.rowCount;
  const visibleNodes = model.visibleNodeCount;
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 20,
    overscan: 24,
  });
  const toggle = (id: string) => {
    model.toggle(id);
    rerender();
  };
  const expandAll = () => {
    model.expandAll();
    rerender();
  };
  const collapseAll = () => {
    model.collapseAll();
    rerender();
  };
  const lineDigits = Math.max(2, String(rowCount).length);
  const gutterWidth = `calc(${lineDigits + 1}ch + 22px)`;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1">
        <span className="font-mono text-[10px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          JSON tree
        </span>
        <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {visibleNodes} visible node{visibleNodes === 1 ? '' : 's'}
        </span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={expandAll}
          title={`Expand all JSON nodes (${initialExpansion.total})`}
          className="rounded px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
        >
          Expand all
        </button>
        <button
          type="button"
          onClick={collapseAll}
          title="Collapse all JSON nodes"
          className="rounded px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
        >
          Collapse all
        </button>
      </div>
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-auto py-1.5"
        role="tree"
        aria-label="JSON tree"
      >
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            position: 'relative',
            minWidth: '100%',
          }}
        >
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const index = virtualRow.index;
            const row: JsonTreeRow | undefined = model.rowAt(index);
            if (!row) return null;
            const lineNumber = (
              <span
                className="sticky left-0 z-[1] flex shrink-0 items-center gap-0.5 self-start bg-[var(--htk-canvas)] pr-1 font-mono text-[11px] leading-[20px] text-[var(--htk-text-tertiary)] group-hover:bg-[var(--htk-raised)]"
                style={{ width: gutterWidth }}
              >
                <span
                  className="min-w-0 flex-1 select-none text-right tabular-nums"
                  style={{ width: `${lineDigits}ch` }}
                >
                  {index + 1}
                </span>
                {row.kind === 'node' && row.canExpand ? (
                  <button
                    type="button"
                    aria-label={row.expanded ? 'Collapse node' : 'Expand node'}
                    aria-expanded={row.expanded}
                    title={row.expanded ? 'Collapse' : 'Expand'}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggle(row.id);
                    }}
                    className="flex h-5 w-4 shrink-0 items-center justify-center rounded text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] focus-visible:ring-1 focus-visible:ring-[var(--htk-signal)]"
                  >
                    {row.expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </button>
                ) : (
                  <span className="h-5 w-4 shrink-0" aria-hidden="true" />
                )}
              </span>
            );
            let body: ReactNode;
            if (row.kind === 'more') {
              body = (
                <div
                  className="htk-data min-w-0 flex-1 pr-3 text-[var(--htk-text-tertiary)] leading-[20px]"
                  style={{ paddingLeft: row.depth * 14 + 4 }}
                >
                  … {row.hidden} more
                </div>
              );
            } else if (row.kind === 'close') {
              body = (
                <div
                  className="htk-data min-w-0 flex-1 pr-3 font-medium text-[var(--htk-text-secondary)] leading-[20px]"
                  style={{ paddingLeft: row.depth * 14 + 4 }}
                >
                  {row.text}
                </div>
              );
            } else {
              const nodeValue = row.value;
              const isCollection = nodeValue !== null && typeof nodeValue === 'object';
              body = (
                <div
                  className="flex min-w-0 flex-1 items-start pr-3 leading-[20px]"
                  style={{ paddingLeft: row.depth * 14 + 4 }}
                >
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
                      <span style={{ color: jsonScalarTone(nodeValue) }}>
                        {jsonScalarValue(nodeValue)}
                      </span>
                      <span className="text-[var(--htk-text-tertiary)]">{jsonTypeName(nodeValue)}</span>
                    </span>
                  )}
                </div>
              );
            }
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                role={row.kind === 'node' ? 'treeitem' : undefined}
                aria-level={row.kind === 'node' ? row.depth + 1 : undefined}
                aria-expanded={
                  row.kind === 'node' && row.canExpand ? row.expanded : undefined
                }
                className={cn(
                  'group flex min-w-0 items-start',
                  row.kind === 'node' && 'hover:bg-[var(--htk-raised)]',
                )}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                {lineNumber}
                {body}
              </div>
            );
          })}
        </div>
      </div>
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
  const [format, setFormat] = useState<'auto' | ResponseTextFormat>('auto');
  const [wrap, setWrap] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filterLines, setFilterLines] = useState(false);
  const [markupPreview, setMarkupPreview] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [grpcState, setGrpcState] = useState<GrpcBody | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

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
    };
  }, [base64, contentType]);

  useEffect(() => {
    setMarkupPreview(false);
    setFormat('auto');
    setSearchOpen(false);
    setQuery('');
    setFilterLines(false);
    setSaveError(null);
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

  const kind = decoded?.kind ?? 'text';

  const jsonParsed = useMemo(
    () =>
      decoded && (kind === 'json' || kind === 'text')
        ? tryDecodeJson(decoded.text)
        : null,
    [decoded, kind],
  );

  const detectedFormat = useMemo<ResponseTextFormat>(
    () =>
      decoded
        ? detectResponseTextFormat(contentType, decoded.kind, decoded.text)
        : 'text',
    [decoded, contentType],
  );
  const effectiveFormat: ResponseTextFormat =
    format === 'auto' ? detectedFormat : format;
  const textLikeKind =
    kind === 'json' || kind === 'html' || kind === 'xml' || kind === 'text';
  const queryActive = query.trim().length > 0;
  const showJsonTree = Boolean(
    textLikeKind &&
      effectiveFormat === 'json' &&
      jsonTree &&
      jsonParsed?.valid &&
      !queryActive,
  );
  const formatted = useMemo(() => {
    if (!decoded || !textLikeKind) {
      return { text: decoded?.text ?? '', warning: null as string | null };
    }
    if (showJsonTree) {
      // The tree renders parsed data directly; avoid allocating a full pretty
      // string duplicate of a large JSON body.
      return { text: decoded.text, warning: null as string | null };
    }
    if (
      decoded.text.length > RESPONSE_TEXT_FORMAT_MAX_CHARS &&
      effectiveFormat !== 'text'
    ) {
      return {
        text: decoded.text,
        warning: `Skipped whole-body ${RESPONSE_TEXT_FORMAT_LABELS[effectiveFormat]} formatting for this ${describeBytes(decoded.text.length)} response; showing syntax-highlighted raw text.`,
      };
    }
    return formatResponseText(decoded.text, effectiveFormat);
  }, [decoded, textLikeKind, effectiveFormat, showJsonTree]);
  const searchableText =
    mode === 'raw'
      ? decoded?.text ?? ''
      : mode === 'base64'
        ? base64 ?? ''
        : mode === 'hex'
          ? ''
          : textLikeKind
            ? formatted.text
            : decoded?.text ?? '';
  const matchCount = useMemo(() => {
    if (!queryActive) return 0;
    if (mode === 'hex' && decoded) {
      return countHexSearchMatches(decoded.bytes, query);
    }
    return countSearchMatches(searchableText, query);
  }, [queryActive, mode, decoded, searchableText, query]);
  const wrapClass = wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre';

  const bodyCopyText = useCallback(() => {
    if (!base64) return '';
    const bytes = decodeBase64(base64);
    const kindNow = detectBodyKind(contentType, bytes);
    let copyText = '';
    if (mode === 'hex') {
      copyText = hexDump(bytes, bytes.length);
    } else if (mode === 'base64') {
      copyText = base64;
    } else if (mode === 'raw') {
      copyText = bytesToText(bytes);
    } else if (textLikeKind) {
      const textNow = bytesToText(bytes);
      copyText = formatResponseText(textNow, effectiveFormat).text;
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
    return copyText;
  }, [base64, contentType, mode, textLikeKind, effectiveFormat]);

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

  const renderTextBlock = (
    text: string,
    leading?: ReactNode,
    formatOverride: ResponseTextFormat | null = null,
  ) => (
    <ResponseTextBlock
      text={text}
      leading={leading}
      format={formatOverride}
      query={query}
      filter={filterLines}
      wrapClass={wrapClass}
    />
  );

  const renderPretty = () => {
    if (decoded.bytes.length === 0) {
      return (
        <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
          Empty body
        </div>
      );
    }
    if (textLikeKind) {
      if (
        (effectiveFormat === 'html' || effectiveFormat === 'xml') &&
        markupPreview &&
        !queryActive
      ) {
        return (
          <iframe
            title="Body preview"
            sandbox=""
            srcDoc={decoded.text}
            className="h-full w-full border-0 bg-white"
          />
        );
      }
      if (
        effectiveFormat === 'markdown' &&
        markupPreview &&
        !queryActive
      ) {
        return <MarkdownPreview text={decoded.text} wrap={wrap} />;
      }
      if (showJsonTree && jsonParsed?.valid) {
        return <JsonTree value={jsonParsed.value} />;
      }
      const notices: ReactNode[] = [];
      if (decoded.clippedRaw) {
        notices.push(
          <Note key="clipped" tone="warn">
            Showing the first {describeBytes(BODY_RAW_RENDER_LIMIT)} of{' '}
            {describeBytes(decoded.bytes.length)}. Copy and Save use the full body.
          </Note>,
        );
      }
      if (formatted.warning) {
        notices.push(
          <Note key="format-warning" tone="warn">
            {formatted.warning}
          </Note>,
        );
      }
      return renderTextBlock(
        formatted.text,
        notices.length > 0 ? <>{notices}</> : undefined,
        effectiveFormat,
      );
    }
    switch (kind) {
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
                  <pre
                    className={cn(
                      'htk-data m-0 text-[var(--htk-text-primary)]',
                      wrapClass,
                    )}
                  >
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
          if (parsed.valid && jsonTree && !queryActive) {
            return <JsonTree value={parsed.value} />;
          }
          return renderTextBlock(text, undefined, parsed.valid ? 'json' : 'text');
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
      default:
        return renderTextBlock(decoded.text);
    }
  };

  const renderRaw = () =>
    renderTextBlock(
      decoded.text,
      decoded.clippedRaw ? (
        <Note tone="warn">
          Showing the first {describeBytes(BODY_RAW_RENDER_LIMIT)} of{' '}
          {describeBytes(decoded.bytes.length)}. Copy and Save use the full body.
        </Note>
      ) : undefined,
      textLikeKind ? effectiveFormat : null,
    );

  const renderBase64 = () => (
    <Base64View base64={base64 ?? ''} query={query} />
  );

  const renderHex = () => <HexView bytes={decoded.bytes} query={query} />;

  const formatOptions = [
    {
      value: 'auto',
      label: `Auto (${RESPONSE_TEXT_FORMAT_LABELS[detectedFormat]})`,
    },
    ...RESPONSE_TEXT_FORMATS.map((item) => ({
      value: item,
      label: RESPONSE_TEXT_FORMAT_LABELS[item],
    })),
  ];
  const previewable =
    effectiveFormat === 'html' ||
    effectiveFormat === 'xml' ||
    effectiveFormat === 'markdown';
  const kindDisplay = textLikeKind
    ? RESPONSE_TEXT_FORMAT_LABELS[effectiveFormat].toLowerCase()
    : kindLabel(kind);
  const kindDisplayColor =
    textLikeKind && effectiveFormat !== 'text'
      ? effectiveFormat === 'json'
        ? 'var(--htk-signal)'
        : effectiveFormat === 'javascript' ||
            effectiveFormat === 'markdown' ||
            effectiveFormat === 'yaml'
          ? 'var(--htk-warn)'
          : 'var(--htk-info)'
      : kindColor(kind);
  const modes: { value: ViewMode; label: string }[] = [
    { value: 'pretty', label: 'Pretty' },
    { value: 'raw', label: 'Raw' },
    { value: 'base64', label: 'Base64' },
    { value: 'hex', label: 'Hex' },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--htk-canvas)]">
      <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        <div className="flex items-center gap-2">
          <Tag label={kindDisplay} color={kindDisplayColor} />
          <span
            className="htk-data min-w-0 flex-1 truncate text-[var(--htk-text-secondary)]"
            title={contentType || 'no content type'}
          >
            {contentType.trim() || 'no content type'}
          </span>
          {mode === 'pretty' && textLikeKind ? (
            <SelectMenu
              ariaLabel="Response format"
              value={format}
              onChange={(value) => {
                setFormat(value as 'auto' | ResponseTextFormat);
                setMarkupPreview(value === 'markdown');
              }}
              options={formatOptions}
              className="h-6 w-[122px] shrink-0 px-1.5 font-mono text-[10px] text-[var(--htk-text-secondary)]"
              itemClassName="text-[11px]"
              menuClassName="min-w-[138px]"
            />
          ) : null}
          <span className="htk-numeric shrink-0 text-[var(--htk-text-tertiary)]">
            {describeBytes(decoded.bytes.length)}
          </span>
        </div>
        <div className="mt-2 flex min-w-0 items-center gap-1 overflow-x-auto scrollbar-hide">
          <Tabs
            value={mode}
            onValueChange={(value) => setMode(value as ViewMode)}
            variant="underline"
            className="inline-flex min-w-0 max-w-full"
          >
            <TabsList
              className="border-b border-[var(--htk-hairline)] bg-transparent px-0"
              wrapperClassName="shrink-0"
            >
              {modes.map((item) => (
                <TabsTrigger
                  key={item.value}
                  value={item.value}
                  className="h-7 min-h-0 px-1.5 pb-0 pt-0 font-mono text-[10px] font-medium"
                >
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {mode === 'pretty' && previewable && !queryActive ? (
            <Tabs
              value={markupPreview ? 'preview' : 'source'}
              onValueChange={(value) => setMarkupPreview(value === 'preview')}
              variant="underline"
              className="ml-1 inline-flex min-w-0 max-w-full"
            >
              <TabsList
                className="border-b border-[var(--htk-hairline)] bg-transparent px-0"
                wrapperClassName="shrink-0"
              >
                <TabsTrigger
                  value="source"
                  className="h-7 min-h-0 px-1.5 pb-0 pt-0 font-mono text-[10px]"
                >
                  Source
                </TabsTrigger>
                <TabsTrigger
                  value="preview"
                  className="h-7 min-h-0 px-1.5 pb-0 pt-0 font-mono text-[10px]"
                >
                  Preview
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              aria-label="Search response"
              aria-pressed={searchOpen}
              title="Search response"
              onClick={() => {
                if (!searchOpen) {
                  setSearchOpen(true);
                  window.setTimeout(() => searchInputRef.current?.focus(), 0);
                } else {
                  setSearchOpen(false);
                  setQuery('');
                  setFilterLines(false);
                }
              }}
              className={cn(
                'inline-flex h-6 items-center justify-center rounded px-1.5 text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
                searchOpen && 'bg-[var(--htk-raised)] text-[var(--htk-text-primary)]',
              )}
            >
              <Search size={11} />
            </button>
            <button
              type="button"
              aria-label={wrap ? 'Unwrap lines' : 'Wrap lines'}
              aria-pressed={wrap}
              title={wrap ? 'Unwrap lines' : 'Wrap lines'}
              onClick={() => setWrap((value) => !value)}
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10px] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
                wrap
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'text-[var(--htk-text-secondary)]',
              )}
            >
              <WrapText size={11} />
              Wrap
            </button>
            <CopyButton value={bodyCopyText} label="Copy" showLabel />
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
        {searchOpen ? (
          <div className="mt-2 flex items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 py-1">
            <Search size={11} className="shrink-0 text-[var(--htk-text-tertiary)]" />
            <input
              ref={searchInputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search response"
              spellCheck={false}
              aria-label="Search response"
              className="h-5 min-w-0 flex-1 bg-transparent font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)]"
            />
            {queryActive ? (
              <span className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {matchCount} {matchCount === 1 ? 'match' : 'matches'}
              </span>
            ) : null}
            <button
              type="button"
              aria-pressed={filterLines}
              disabled={!queryActive}
              title="Show only matching lines"
              onClick={() => setFilterLines((value) => !value)}
              className={cn(
                'inline-flex h-5 shrink-0 items-center gap-1 rounded px-1 font-mono text-[10px] outline-none disabled:opacity-40',
                filterLines && queryActive
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
              )}
            >
              <ListFilter size={10} />
              Filter
            </button>
            <button
              type="button"
              aria-label="Close search"
              onClick={() => {
                setSearchOpen(false);
                setQuery('');
                setFilterLines(false);
              }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            >
              <X size={11} />
            </button>
          </div>
        ) : null}
        {saveError ? (
          <div className="mt-1 truncate font-mono text-[10px] text-[var(--htk-danger)]">{saveError}</div>
        ) : null}
      </div>
      <div className="min-h-0 flex-1">
        {mode === 'pretty'
          ? renderPretty()
          : mode === 'raw'
            ? renderRaw()
            : mode === 'base64'
              ? renderBase64()
              : renderHex()}
      </div>
    </div>
  );
}
