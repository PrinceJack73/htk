import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import {
  SNIPPET_FORMATS,
  buildSnippet,
  type SnippetFormat,
  type SnippetRequest,
} from '@/lib/capture-request';
import { ActionButton, CaptureDialog } from './ui';
import { cn } from '@/lib/utils';

export function CodeSnippetDialog({
  request,
  onClose,
}: {
  request: SnippetRequest;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<SnippetFormat>('curl');
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  const snippet = useMemo(() => buildSnippet(format, request), [format, request]);
  const selected = SNIPPET_FORMATS.find((item) => item.value === format);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard failure
    }
  };

  const renderList = (isTest: boolean) => (
    <div className="space-y-0.5">
      {SNIPPET_FORMATS.filter((item) => item.isTest === isTest).map((item) => {
        const active = item.value === format;
        return (
          <button
            key={item.value}
            type="button"
            onClick={() => {
              setFormat(item.value);
              setCopied(false);
            }}
            className={cn(
              'flex h-7 w-full items-center rounded-md px-2 text-left font-mono text-[11px] outline-none transition-colors',
              active
                ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
            )}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );

  return (
    <CaptureDialog
      title="Copy as code"
      subtitle="Captured values, including the request body. These snippets are for local use and are not redacted. Use Share report when sending a request to someone else."
      onClose={onClose}
      className="w-[860px]"
    >
      <div className="flex h-[min(560px,60vh)] min-h-0">
        <div className="w-[210px] shrink-0 overflow-auto border-r border-[var(--htk-hairline)] p-3">
          <div className="mb-1 px-2 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Code
          </div>
          {renderList(false)}
          <div className="mb-1 mt-4 px-2 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Tests
          </div>
          {renderList(true)}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] px-3">
            <span className="font-mono text-[11px] font-medium text-[var(--htk-text-secondary)]">
              {selected?.label}
            </span>
            <div className="ml-auto">
              <ActionButton kind="outline" onClick={() => void copy()}>
                {copied ? <Check size={11} /> : <Copy size={11} />}
                {copied ? 'Copied' : 'Copy snippet'}
              </ActionButton>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-auto bg-[var(--htk-canvas)] p-3">
            <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
              {snippet}
            </pre>
          </div>
        </div>
      </div>
    </CaptureDialog>
  );
}
