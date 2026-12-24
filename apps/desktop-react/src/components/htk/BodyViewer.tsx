import { useMemo, useState } from 'react';
import {
  bytesToText,
  decodeBase64,
  looksBinary,
  prettyJson,
  toHexDump,
} from '@/lib/format';
import { cn } from '@/lib/utils';

type ViewMode = 'pretty' | 'raw' | 'hex';

export function BodyViewer({
  base64,
  loading = false,
  error = null,
  emptyLabel = 'No body',
  contentType = '',
}: {
  base64: string | null;
  loading?: boolean;
  error?: string | null;
  emptyLabel?: string;
  contentType?: string;
}) {
  const [mode, setMode] = useState<ViewMode>('pretty');
  const decoded = useMemo(() => {
    if (!base64) return { text: '', binary: false, hex: '' };
    const bytes = decodeBase64(base64);
    const binary = looksBinary(bytes);
    const text = binary ? '' : bytesToText(bytes);
    const json = binary ? { pretty: '', isJson: false } : prettyJson(text);
    return {
      text,
      jsonText: json.pretty,
      isJson: json.isJson,
      binary,
      hex: toHexDump(bytes),
      size: bytes.length,
    };
  }, [base64]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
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
  if (!base64) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
        {emptyLabel}
      </div>
    );
  }

  const available: ViewMode[] = decoded.binary
    ? ['hex']
    : decoded.isJson
      ? ['pretty', 'raw', 'hex']
      : ['raw', 'hex'];
  const activeMode = available.includes(mode) ? mode : available[0];
  const content =
    activeMode === 'hex'
      ? decoded.hex
      : activeMode === 'pretty'
        ? decoded.jsonText || decoded.text
        : decoded.text;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] px-3">
        <span className="text-[11px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          {contentType || 'body'}
        </span>
        {decoded.size !== undefined ? (
          <span className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
            {decoded.size.toLocaleString()} bytes
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-0.5">
          {available.map((item) => (
            <button
              key={item}
              type="button"
              onClick={() => setMode(item)}
              className={cn(
                'rounded px-1.5 py-0.5 text-[11px] capitalize outline-none transition-colors',
                activeMode === item
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
              )}
            >
              {item}
            </button>
          ))}
        </div>
      </div>
      <pre className="htk-data m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-3 text-[var(--htk-text-primary)]">
        {content}
      </pre>
    </div>
  );
}
