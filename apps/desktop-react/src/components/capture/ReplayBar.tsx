import { Play } from 'lucide-react';
import type { Header } from '@shared/contract';
import { ActionButton } from './ui';

export interface ReplayOverrides {
  method?: string;
  url?: string;
  headers?: Header[];
  removeHeaders?: string[];
  bodyBase64?: string;
}

export function ReplayBar({
  busy,
  status,
  onReplay,
  disabled = false,
  label = 'Replay',
  hint,
}: {
  busy: boolean;
  status: string | null;
  onReplay: () => void;
  disabled?: boolean;
  label?: string;
  hint?: string | null;
}) {
  const failed = status?.startsWith('Replay failed');
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
      <ActionButton kind="outline" onClick={onReplay} disabled={busy || disabled}>
        <Play size={11} /> {busy ? 'Replaying…' : label}
      </ActionButton>
      {hint ? (
        <span className="shrink-0 rounded bg-[var(--htk-signal-dim)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-signal)]">
          {hint}
        </span>
      ) : null}
      {busy ? (
        <span className="font-mono text-[11px] text-[var(--htk-text-secondary)]">Replaying…</span>
      ) : status ? (
        <span
          className="min-w-0 flex-1 truncate font-mono text-[11px]"
          style={{ color: failed ? 'var(--htk-danger)' : 'var(--htk-text-secondary)' }}
          title={status}
        >
          {status}
        </span>
      ) : (
        <span className="flex-1" />
      )}
    </div>
  );
}
