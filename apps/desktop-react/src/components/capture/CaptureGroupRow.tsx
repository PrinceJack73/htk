import { ChevronDown, ChevronRight, Globe } from 'lucide-react';
import type { CaptureGroupSummary } from '@/lib/capture-groups';
import { formatBytes } from '@/lib/format';
import { cn } from '@/lib/utils';

function relativeActivity(timestampMs: number, nowMs: number): string {
  if (!timestampMs) return 'never';
  const delta = Math.max(0, nowMs - timestampMs);
  if (delta < 1000) return 'just now';
  if (delta < 60_000) return `${Math.floor(delta / 1000)}s ago`;
  if (delta < 60 * 60_000) return `${Math.floor(delta / 60_000)}m ago`;
  if (delta < 24 * 60 * 60_000) return `${Math.floor(delta / (60 * 60_000))}h ago`;
  return `${Math.floor(delta / (24 * 60 * 60_000))}d ago`;
}

export interface CaptureGroupRowProps {
  group: CaptureGroupSummary;
  /** True while a search query or request filter is active. */
  filtering: boolean;
  /** Requests added while this group stayed collapsed since it was last viewed. */
  newCount: number;
  nowMs: number;
  onToggle: () => void;
}

export function CaptureGroupRow({
  group,
  filtering,
  newCount,
  nowMs,
  onToggle,
}: CaptureGroupRowProps) {
  const showMatching = filtering && group.matchingCount !== group.totalCount;
  return (
    <div
      role="option"
      aria-selected={false}
      aria-expanded={group.expanded}
      tabIndex={0}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onToggle();
        }
      }}
      className={cn(
        'group relative flex h-8 w-full cursor-default items-center gap-2 border-b border-[color-mix(in_srgb,var(--htk-hairline)_75%,transparent)] bg-[color-mix(in_srgb,var(--htk-raised)_45%,var(--htk-canvas))] pl-1.5 pr-3 text-left outline-none transition-colors duration-75 hover:bg-[var(--htk-raised)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--htk-signal)]',
      )}
    >
      <button
        type="button"
        aria-label={group.expanded ? `Collapse ${group.domain}` : `Expand ${group.domain}`}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
      >
        {group.expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded border border-[var(--htk-hairline)] bg-[var(--htk-surface)] text-[var(--htk-text-secondary)]">
        <Globe size={11} />
      </span>
      <span
        className="htk-data min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--htk-text-primary)]"
        title={group.domain}
      >
        {group.domain}
      </span>
      {newCount > 0 && !group.expanded ? (
        <span className="shrink-0 rounded-full border border-[color-mix(in_srgb,var(--htk-signal)_40%,transparent)] bg-[var(--htk-signal-dim)] px-1.5 py-0.5 font-mono text-[10px] leading-none text-[var(--htk-signal)]">
          +{newCount} new
        </span>
      ) : null}
      <span
        className="htk-numeric shrink-0 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-1.5 py-0.5 font-mono text-[10px] leading-none text-[var(--htk-text-secondary)]"
        title={`${group.totalCount.toLocaleString()} requests captured for ${group.domain}`}
      >
        {group.totalCount.toLocaleString()} requests
      </span>
      {showMatching ? (
        <span className="htk-numeric shrink-0 font-mono text-[10px] text-[var(--htk-signal)]">
          {group.matchingCount.toLocaleString()} matching
        </span>
      ) : null}
      {group.errorCount > 0 ? (
        <span className="htk-numeric shrink-0 font-mono text-[10px] text-[var(--htk-danger)]">
          {group.errorCount.toLocaleString()} failed
        </span>
      ) : null}
      <span className="htk-numeric w-[54px] shrink-0 text-right font-mono text-[10px] text-[var(--htk-text-secondary)]">
        {formatBytes(group.totalBytes)}
      </span>
      <span className="w-[86px] shrink-0 truncate text-right font-mono text-[10px] text-[var(--htk-text-tertiary)]">
        last: {relativeActivity(group.lastSeenAt, nowMs)}
      </span>
    </div>
  );
}
