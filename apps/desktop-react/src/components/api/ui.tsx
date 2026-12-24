import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

export function Button({
  children,
  onClick,
  variant = 'outline',
  size = 'md',
  disabled,
  title,
  className,
  type = 'button',
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: 'signal' | 'outline' | 'quiet' | 'danger';
  size?: 'sm' | 'md' | 'xs';
  disabled?: boolean;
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
        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md outline-none transition-colors disabled:opacity-40',
        size === 'xs' && 'h-6 px-1.5 text-[10px]',
        size === 'sm' && 'h-7 px-2 text-[11px]',
        size === 'md' && 'h-8 px-2.5 text-[12px]',
        variant === 'signal' &&
          'bg-[var(--htk-signal)] font-medium text-[#0a0b0d] hover:brightness-95',
        variant === 'outline' &&
          'border border-[var(--htk-border-strong)] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]',
        variant === 'quiet' &&
          'border border-transparent text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
        variant === 'danger' &&
          'border border-[color-mix(in_srgb,var(--htk-danger)_40%,transparent)] text-[var(--htk-danger)] hover:bg-[color-mix(in_srgb,var(--htk-danger)_10%,transparent)]',
        className,
      )}
    >
      {children}
    </button>
  );
}

export function IconButton({
  label,
  onClick,
  disabled,
  danger,
  children,
  className,
}: {
  label: string;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  danger?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] outline-none transition-colors hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-35 disabled:hover:bg-transparent',
        danger && 'hover:text-[var(--htk-danger)]',
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Label({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]',
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Tag({
  children,
  color = 'var(--htk-text-secondary)',
  className,
}: {
  children: ReactNode;
  color?: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-[3px] border px-1 py-0.5 font-mono text-[9px] font-medium uppercase leading-none',
        className,
      )}
      style={{
        color,
        borderColor: `color-mix(in srgb, ${color} 35%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${color} 10%, transparent)`,
      }}
    >
      {children}
    </span>
  );
}

export function Notice({
  children,
  tone = 'warn',
  onDismiss,
  className,
}: {
  children: ReactNode;
  tone?: 'warn' | 'danger' | 'signal' | 'info';
  onDismiss?: () => void;
  className?: string;
}) {
  const color =
    tone === 'danger'
      ? 'var(--htk-danger)'
      : tone === 'signal'
        ? 'var(--htk-signal)'
        : tone === 'info'
          ? 'var(--htk-info)'
          : 'var(--htk-warn)';
  return (
    <div
      className={cn(
        'flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-[11px]',
        className,
      )}
      style={{
        color,
        borderColor: `color-mix(in srgb, ${color} 32%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${color} 8%, transparent)`,
      }}
    >
      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">{children}</div>
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          className="shrink-0 opacity-70 hover:opacity-100"
          aria-label="Dismiss"
        >
          <X size={11} />
        </button>
      ) : null}
    </div>
  );
}

export function Input({
  value,
  onChange,
  placeholder,
  mono = true,
  type = 'text',
  disabled,
  className,
  onKeyDown,
  inputMode,
  list,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  mono?: boolean;
  type?: string;
  disabled?: boolean;
  className?: string;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode'];
  list?: string;
}) {
  return (
    <input
      type={type}
      value={value}
      disabled={disabled}
      list={list}
      inputMode={inputMode}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      spellCheck={false}
      className={cn(
        'h-7 w-full min-w-0 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)] disabled:opacity-50',
        mono && 'font-mono',
        className,
      )}
    />
  );
}

export function TextArea({
  value,
  onChange,
  placeholder,
  rows = 4,
  mono = true,
  disabled,
  className,
  onKeyDown,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  rows?: number;
  mono?: boolean;
  disabled?: boolean;
  className?: string;
  onKeyDown?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  return (
    <textarea
      value={value}
      rows={rows}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      spellCheck={false}
      className={cn(
        'w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)] disabled:opacity-50',
        mono && 'htk-data',
        className,
      )}
    />
  );
}

export function Select({
  value,
  onChange,
  options,
  className,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  className?: string;
  disabled?: boolean;
}) {
  return (
    <select
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      className={cn(
        'h-7 min-w-0 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-1.5 text-[12px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)] disabled:opacity-50',
        className,
      )}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--htk-text-secondary)]">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="h-3 w-3 accent-[var(--htk-signal)]"
      />
      {label ? <span>{label}</span> : null}
    </label>
  );
}

export function Modal({
  title,
  subtitle,
  icon,
  onClose,
  children,
  width = 760,
  height,
  footer,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  width?: number;
  height?: number | string;
  footer?: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-full flex-col overflow-hidden rounded-lg border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] shadow-2xl"
        style={{ width, height }}
        role="dialog"
        aria-modal="true"
      >
        <div className="flex shrink-0 items-start gap-2.5 border-b border-[var(--htk-hairline)] px-4 py-3">
          {icon ? (
            <span className="mt-0.5 text-[var(--htk-signal)]">{icon}</span>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="font-display text-[15px] font-semibold text-[var(--htk-text-primary)]">
              {title}
            </div>
            {subtitle ? (
              <div className="mt-0.5 text-[11.5px] leading-[1.45] text-[var(--htk-text-secondary)]">
                {subtitle}
              </div>
            ) : null}
          </div>
          <IconButton label="Close" onClick={onClose}>
            <X size={14} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
        {footer ? (
          <div className="flex shrink-0 items-center gap-2 border-t border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-4 py-2.5">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function Segmented({
  value,
  onChange,
  options,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: ReactNode; count?: number }[];
  className?: string;
}) {
  return (
    <div
      className={cn(
        'inline-flex items-center gap-0.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-0.5',
        className,
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          className={cn(
            'inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] outline-none transition-colors',
            value === option.value
              ? 'bg-[var(--htk-raised)] text-[var(--htk-text-primary)]'
              : 'text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]',
          )}
        >
          {option.label}
          {option.count != null ? (
            <span className="font-mono text-[9.5px] text-[var(--htk-text-tertiary)]">
              {option.count}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

export function UnderlineTabs({
  value,
  onChange,
  options,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: ReactNode; count?: number }[];
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2',
        className,
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          className={cn(
            'relative inline-flex h-9 shrink-0 items-center gap-1 px-2.5 text-[12px] outline-none transition-colors',
            value === option.value
              ? 'text-[var(--htk-text-primary)] after:absolute after:inset-x-2 after:bottom-0 after:h-[2px] after:bg-[var(--htk-signal)]'
              : 'text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]',
          )}
        >
          {option.label}
          {option.count != null ? (
            <span className="font-mono text-[9.5px] text-[var(--htk-text-tertiary)]">
              {option.count}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
