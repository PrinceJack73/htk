import { useMemo } from 'react';
import { GitCompare } from 'lucide-react';
import {
  buildResponseDiff,
  type DiffExchange,
} from '@/lib/share';
import { CopyButton, DialogShell } from './DialogShell';
import { cn } from '@/lib/utils';

export interface ResponseDiffDialogProps {
  open?: boolean;
  /** Precomputed diff text; when omitted, built from previous/current. */
  diff?: string;
  previous?: DiffExchange;
  current?: DiffExchange;
  previousBody?: string | null;
  currentBody?: string | null;
  onClose: () => void;
}

export function ResponseDiffDialog({
  open = true,
  diff,
  previous,
  current,
  previousBody,
  currentBody,
  onClose,
}: ResponseDiffDialogProps) {
  const text = useMemo(() => {
    if (diff !== undefined) return diff;
    if (previous && current) {
      return buildResponseDiff({ previous, current, previousBody, currentBody });
    }
    return '(no responses selected to compare)';
  }, [diff, previous, current, previousBody, currentBody]);

  const lines = text.split('\n');

  return (
    <DialogShell
      open={open}
      title="Compare responses"
      subtitle="- previous   + current"
      icon={<GitCompare size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[880px]"
      footer={
        <>
          <CopyButton text={text} label="Copy diff" />
          <span className="ml-auto text-[11px] text-[var(--htk-text-tertiary)]">
            The nearest earlier request with the same method, host and path is
            used as the baseline.
          </span>
        </>
      }
    >
      <div className="max-h-[60vh] overflow-auto rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
        <pre className="htk-data whitespace-pre-wrap break-words text-[12px] leading-5">
          {lines.map((line, index) => (
            <div
              key={`${index}-${line.slice(0, 12)}`}
              className={cn(
                line.startsWith('+') && !line.startsWith('+++')
                  ? 'bg-[color-mix(in_srgb,var(--htk-signal)_10%,transparent)] text-[var(--htk-signal)]'
                  : line.startsWith('-') && !line.startsWith('---')
                    ? 'bg-[color-mix(in_srgb,var(--htk-danger)_10%,transparent)] text-[var(--htk-danger)]'
                    : line.startsWith('@@') || line.startsWith('+++') || line.startsWith('---')
                      ? 'text-[var(--htk-info)]'
                      : 'text-[var(--htk-text-secondary)]',
              )}
            >
              {line || ' '}
            </div>
          ))}
        </pre>
      </div>
    </DialogShell>
  );
}
