import { useEffect, useRef, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface DialogShellProps {
  open?: boolean;
  title: string;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  widthClass?: string;
}

/** Shared modal surface using the Obsidian & Signal palette. */
export function DialogShell({
  open = true,
  title,
  subtitle,
  icon,
  onClose,
  children,
  footer,
  className,
  bodyClassName,
  widthClass = 'w-full max-w-[860px]',
}: DialogShellProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn(
          'flex max-h-[calc(100vh-32px)] min-h-[240px] flex-col overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-overlay)] shadow-2xl',
          widthClass,
          className,
        )}
      >
        <div className="flex shrink-0 items-start gap-2 border-b border-[var(--htk-hairline)] px-4 py-3">
          {icon ? (
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center text-[var(--htk-signal)]">
              {icon}
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <h2 className="font-display text-[15px] font-semibold tracking-[-0.1px] text-[var(--htk-text-primary)]">
                {title}
              </h2>
              {subtitle ? (
                <div className="min-w-0 truncate text-[11px] text-[var(--htk-text-tertiary)]">
                  {subtitle}
                </div>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            aria-label="Close dialog"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
          >
            <X size={14} />
          </button>
        </div>
        <div className={cn('min-h-0 flex-1 overflow-auto p-4', bodyClassName)}>
          {children}
        </div>
        {footer ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-4 py-2.5">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export type DialogButtonVariant = 'signal' | 'outline' | 'quiet' | 'danger' | 'warn';

export function DialogButton({
  children,
  onClick,
  disabled = false,
  variant = 'outline',
  title,
  className,
  type = 'button',
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  variant?: DialogButtonVariant;
  title?: string;
  className?: string;
  type?: 'button' | 'submit';
}) {
  return (
    <button
      type={type}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        variant === 'signal' &&
          'border-[var(--htk-signal)] bg-[var(--htk-signal)] font-medium text-[#0a0b0d] hover:brightness-95',
        variant === 'outline' &&
          'border-[var(--htk-border-strong)] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]',
        variant === 'quiet' &&
          'border-transparent text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
        variant === 'danger' &&
          'border-[color-mix(in_srgb,var(--htk-danger)_50%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_12%,transparent)] text-[var(--htk-danger)] hover:bg-[color-mix(in_srgb,var(--htk-danger)_20%,transparent)]',
        variant === 'warn' &&
          'border-[color-mix(in_srgb,var(--htk-warn)_50%,transparent)] text-[var(--htk-warn)] hover:bg-[color-mix(in_srgb,var(--htk-warn)_12%,transparent)]',
        className,
      )}
    >
      {children}
    </button>
  );
}

export function DialogSection({
  title,
  description,
  children,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn(
        'rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]',
        className,
      )}
    >
      <div className="border-b border-[var(--htk-hairline)] px-3 py-2">
        <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
          {title}
        </div>
        {description ? (
          <div className="mt-0.5 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
            {description}
          </div>
        ) : null}
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}

export const dialogInputClass =
  'h-7 w-full rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)]';

export const dialogTextareaClass =
  'w-full resize-y rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] p-2 font-mono text-[12px] leading-5 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)]';

export const dialogLabelClass =
  'mb-1 block text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]';

export function useCopyConfirmation(resetMs = 1600): {
  copied: string | null;
  copy: (key: string, text: string) => Promise<void>;
} {
  const [copied, setCopied] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const copy = async (key: string, text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(textarea);
      }
    }
    setCopied(key);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(null), resetMs);
  };
  return { copied, copy };
}

export function CopyButton({
  text,
  label = 'Copy',
  copiedLabel = 'Copied',
  variant = 'outline',
  disabled = false,
  onCopied,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  variant?: DialogButtonVariant;
  disabled?: boolean;
  onCopied?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
  return (
    <DialogButton
      variant={variant}
      disabled={disabled || !text}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          document.body.appendChild(textarea);
          textarea.select();
          try {
            document.execCommand('copy');
          } finally {
            document.body.removeChild(textarea);
          }
        }
        setCopied(true);
        onCopied?.();
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1600);
      }}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
      {copied ? copiedLabel : label}
    </DialogButton>
  );
}

export function StatusLine({
  tone = 'neutral',
  children,
}: {
  tone?: 'neutral' | 'success' | 'warn' | 'danger' | 'info';
  children: React.ReactNode;
}) {
  const color =
    tone === 'success'
      ? 'text-[var(--htk-signal)]'
      : tone === 'warn'
        ? 'text-[var(--htk-warn)]'
        : tone === 'danger'
          ? 'text-[var(--htk-danger)]'
          : tone === 'info'
            ? 'text-[var(--htk-info)]'
            : 'text-[var(--htk-text-tertiary)]';
  return <div className={cn('text-[11px] leading-5', color)}>{children}</div>;
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors outline-none disabled:opacity-40',
        checked
          ? 'border-[var(--htk-signal)] bg-[var(--htk-signal-dim)]'
          : 'border-[var(--htk-border-strong)] bg-[var(--htk-canvas)]',
      )}
    >
      <span
        className={cn(
          'inline-block h-3 w-3 rounded-full transition-transform',
          checked
            ? 'translate-x-[15px] bg-[var(--htk-signal)]'
            : 'translate-x-[2px] bg-[var(--htk-text-tertiary)]',
        )}
      />
    </button>
  );
}
