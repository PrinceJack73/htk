import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Tooltip } from '@/components/motion/tooltip';
import { cn } from '@/lib/utils';

export type ActionKind = 'quiet' | 'outline' | 'signal' | 'danger';

export function actionClass(kind: ActionKind = 'outline', className?: string): string {
  return cn(
    'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium outline-none transition-colors disabled:cursor-default disabled:opacity-40',
    kind === 'quiet' &&
      'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
    kind === 'outline' &&
      'border border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:border-[var(--htk-border-strong)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
    kind === 'signal' &&
      'border border-[color-mix(in_srgb,var(--htk-signal)_45%,transparent)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)] hover:bg-[color-mix(in_srgb,var(--htk-signal)_22%,transparent)]',
    kind === 'danger' &&
      'border border-[color-mix(in_srgb,var(--htk-danger)_40%,transparent)] text-[var(--htk-danger)] hover:bg-[color-mix(in_srgb,var(--htk-danger)_12%,transparent)]',
    className,
  );
}

export function ActionButton({
  children,
  onClick,
  kind = 'quiet',
  disabled = false,
  title,
  className,
  type = 'button',
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: ActionKind;
  disabled?: boolean;
  title?: string;
  className?: string;
  type?: 'button' | 'submit';
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={actionClass(kind, className)}
    >
      {children}
    </button>
  );
}

export function IconAction({
  label,
  onClick,
  disabled = false,
  active = false,
  danger = false,
  children,
  className,
}: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Tooltip content={label} delay={350}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md outline-none transition-colors disabled:opacity-35',
          active
            ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
            : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
          danger && 'hover:text-[var(--htk-danger)]',
          className,
        )}
      >
        {children}
      </button>
    </Tooltip>
  );
}

export function CaptureDialog({
  title,
  subtitle,
  icon,
  onClose,
  children,
  footer,
  className,
}: {
  title: string;
  subtitle?: ReactNode;
  icon?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          'flex max-h-[calc(100vh-48px)] w-[760px] max-w-[calc(100vw-48px)] min-h-0 flex-col overflow-hidden rounded-lg border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] shadow-2xl',
          className,
        )}
      >
        <div className="flex shrink-0 items-start gap-2 border-b border-[var(--htk-hairline)] px-4 pb-3 pt-3">
          {icon ? <span className="mt-0.5 text-[var(--htk-signal)]">{icon}</span> : null}
          <div className="min-w-0 flex-1">
            <div className="font-display text-[14px] font-semibold text-[var(--htk-text-primary)]">
              {title}
            </div>
            {subtitle ? (
              <div className="mt-0.5 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                {subtitle}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            aria-label="Close dialog"
            onClick={onClose}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
          >
            <X size={14} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
        {footer ? (
          <div className="flex shrink-0 items-center gap-2 border-t border-[var(--htk-hairline)] px-4 py-2.5">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function SectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]', className)}>
      {children}
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: { value: T; label: ReactNode; title?: string }[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-0.5',
        className,
      )}
      role="tablist"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            title={option.title}
            onClick={() => onChange(option.value)}
            className={cn(
              'inline-flex h-[18px] items-center rounded-[3px] px-1.5 font-mono text-[10px] font-medium outline-none transition-colors',
              active
                ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                : 'text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function EmptyState({
  title,
  detail,
  action,
}: {
  title: string;
  detail: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
      <div className="text-[13px] font-medium text-[var(--htk-text-secondary)]">{title}</div>
      {detail ? (
        <div className="max-w-[360px] font-mono text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
          {detail}
        </div>
      ) : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function InlineError({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-2 font-mono text-[11px] leading-4 text-[var(--htk-danger)]">
      {children}
    </div>
  );
}

export function InlineNote({ children, tone = 'tertiary' }: { children: ReactNode; tone?: 'tertiary' | 'signal' | 'warn' }) {
  const color =
    tone === 'signal'
      ? 'var(--htk-signal)'
      : tone === 'warn'
        ? 'var(--htk-warn)'
        : 'var(--htk-text-tertiary)';
  return (
    <div className="font-mono text-[11px] leading-4" style={{ color }}>
      {children}
    </div>
  );
}

export const inputClass =
  'h-7 w-full rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]';
