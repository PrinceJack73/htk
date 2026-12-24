import type { ReactNode } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { cn } from '@/lib/utils';

export function RailButton({
  icon,
  label,
  shortcut,
  active = false,
  badge,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  shortcut?: string;
  active?: boolean;
  badge?: number;
  onClick: () => void;
}) {
  return (
    <Tooltip
      content={
        <span className="inline-flex items-center gap-2">
          <span>{label}</span>
          {shortcut ? (
            <kbd className="rounded border border-[var(--htk-hairline)] px-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {shortcut}
            </kbd>
          ) : null}
        </span>
      }
      side="right"
      sideOffset={8}
      delay={350}
    >
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        onClick={onClick}
        className={cn(
          'relative flex h-9 w-9 items-center justify-center rounded-md border border-transparent outline-none transition-colors duration-100 focus-visible:border-[var(--htk-signal)]',
          active
            ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
            : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
        )}
      >
        {icon}
        {badge !== undefined && badge > 0 ? (
          <span className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--htk-warn)] px-1 font-mono text-[9px] font-medium leading-none text-[#0a0b0d]">
            {badge > 99 ? '99+' : badge}
          </span>
        ) : null}
      </button>
    </Tooltip>
  );
}
