import { useMemo, useState } from 'react';
import { Code2, Copy } from 'lucide-react';
import {
  buildSnippet,
  SNIPPET_FORMATS,
  type SnippetFormat,
  type SnippetRequest,
} from '@/lib/share';
import {
  CopyButton,
  DialogShell,
  StatusLine,
} from './DialogShell';
import { cn } from '@/lib/utils';

export interface CodeSnippetDialogProps {
  open?: boolean;
  request: SnippetRequest;
  initialFormat?: SnippetFormat;
  onClose: () => void;
}

export function CodeSnippetDialog({
  open = true,
  request,
  initialFormat = 'curl',
  onClose,
}: CodeSnippetDialogProps) {
  const [format, setFormat] = useState<SnippetFormat>(initialFormat);
  const [copied, setCopied] = useState(false);
  const snippet = useMemo(() => buildSnippet(format, request), [format, request]);
  const active = SNIPPET_FORMATS.find((item) => item.id === format);
  const codeFormats = SNIPPET_FORMATS.filter((item) => !item.isTest);
  const testFormats = SNIPPET_FORMATS.filter((item) => item.isTest);

  return (
    <DialogShell
      open={open}
      title="Copy as code"
      subtitle="captured values, including the request body"
      icon={<Code2 size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[880px]"
      footer={
        <>
          <CopyButton
            text={snippet}
            label={`Copy ${active?.label ?? 'snippet'}`}
            variant="signal"
            onCopied={() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            }}
          />
          {copied ? <StatusLine tone="success">Copied to clipboard.</StatusLine> : null}
          <span className="ml-auto text-[11px] text-[var(--htk-text-tertiary)]">
            Snippets are for local use and are not redacted.
          </span>
        </>
      }
    >
      <div className="grid min-h-[440px] grid-cols-[200px_1fr] gap-3">
        <aside className="min-h-0 overflow-auto rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2">
          <div className="px-1 pb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Code
          </div>
          {codeFormats.map((item) => (
            <FormatRow
              key={item.id}
              label={item.label}
              selected={format === item.id}
              onClick={() => setFormat(item.id)}
            />
          ))}
          <div className="mt-3 px-1 pb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Tests
          </div>
          {testFormats.map((item) => (
            <FormatRow
              key={item.id}
              label={item.label}
              selected={format === item.id}
              onClick={() => setFormat(item.id)}
            />
          ))}
        </aside>
        <div className="min-h-0 overflow-auto rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
          <pre className="htk-data whitespace-pre-wrap break-words text-[11.5px] text-[var(--htk-text-primary)]">
            {snippet}
          </pre>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-2 text-[11px] text-[var(--htk-text-secondary)]">
        <Copy size={12} className="text-[var(--htk-text-tertiary)]" />
        These snippets are for local use and are not redacted. Use Share report
        when sending a request to someone else.
      </div>
    </DialogShell>
  );
}

function FormatRow({
  label,
  selected,
  onClick,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex h-7 w-full items-center rounded-md px-2 text-left text-[12px] outline-none transition-colors',
        selected
          ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
          : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
      )}
    >
      {label}
    </button>
  );
}
