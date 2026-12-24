import { useEffect, useState, type ReactNode } from 'react';
import { StatusDot } from '@/components/htk/StatusDot';
import { cn } from '@/lib/utils';

export const INPUT_CLASS =
  'h-7 w-full min-w-0 rounded-[4px] border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[11px] leading-4 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)] disabled:opacity-45';

export const TEXTAREA_CLASS =
  'w-full min-w-0 resize-y rounded-[4px] border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 font-mono text-[11px] leading-[15px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)] disabled:opacity-45';

export type HtkButtonVariant = 'outline' | 'signal' | 'quiet' | 'danger';

export function HtkButton({
  children,
  onClick,
  variant = 'outline',
  disabled = false,
  icon,
  title,
  className,
  type = 'button',
}: {
  children?: ReactNode;
  onClick?: () => void;
  variant?: HtkButtonVariant;
  disabled?: boolean;
  icon?: ReactNode;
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
        'inline-flex h-7 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[12px] outline-none transition-colors disabled:opacity-40',
        variant === 'signal' &&
          'bg-[var(--htk-signal)] font-medium text-[#0a0b0d] hover:brightness-95',
        variant === 'outline' &&
          'border border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
        variant === 'quiet' &&
          'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
        variant === 'danger' &&
          'border border-[color-mix(in_srgb,var(--htk-danger)_45%,transparent)] text-[var(--htk-danger)] hover:bg-[color-mix(in_srgb,var(--htk-danger)_10%,transparent)]',
        className,
      )}
    >
      {icon}
      {children}
    </button>
  );
}

export const FIELD_LABEL_CLASS =
  'mb-1 block truncate text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]';

export function Field({
  label,
  value,
  onChange,
  placeholder,
  disabled = false,
  className,
  inputClassName,
  mono = true,
}: {
  label?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  inputClassName?: string;
  mono?: boolean;
}) {
  return (
    <label className={cn('block min-w-0', className)}>
      {label ? <span className={FIELD_LABEL_CLASS}>{label}</span> : null}
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        spellCheck={false}
        className={cn(INPUT_CLASS, !mono && 'font-sans text-[12px]', inputClassName)}
      />
    </label>
  );
}

export function TextArea({
  label,
  value,
  onChange,
  placeholder,
  disabled = false,
  className,
  rows = 3,
}: {
  label?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  rows?: number;
}) {
  return (
    <label className={cn('block min-w-0', className)}>
      {label ? <span className={FIELD_LABEL_CLASS}>{label}</span> : null}
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        rows={rows}
        spellCheck={false}
        className={TEXTAREA_CLASS}
      />
    </label>
  );
}

export function NumberField({
  label,
  value,
  onChange,
  allowEmpty = false,
  fallback = 0,
  placeholder,
  disabled = false,
  className,
}: {
  label?: string;
  value: number | null;
  onChange: (value: number | null) => void;
  allowEmpty?: boolean;
  fallback?: number;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  const [text, setText] = useState(value === null ? '' : String(value));

  useEffect(() => {
    setText(value === null ? '' : String(value));
  }, [value]);

  return (
    <label className={cn('block min-w-0', className)}>
      {label ? <span className={FIELD_LABEL_CLASS}>{label}</span> : null}
      <input
        value={text}
        inputMode="numeric"
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          const trimmed = next.trim();
          if (trimmed === '') {
            if (allowEmpty) onChange(null);
            return;
          }
          if (/^-?\d+$/.test(trimmed)) {
            const parsed = Number(trimmed);
            if (Number.isFinite(parsed)) onChange(Math.trunc(parsed));
          }
        }}
        onBlur={() => {
          if (text.trim() === '') {
            if (allowEmpty) {
              setText('');
              onChange(null);
            } else {
              setText(String(fallback));
              onChange(fallback);
            }
            return;
          }
          if (/^-?\d+$/.test(text.trim())) {
            setText(String(Math.trunc(Number(text.trim()))));
          } else {
            setText(String(fallback));
            onChange(fallback);
          }
        }}
        className={INPUT_CLASS}
      />
    </label>
  );
}

export function Toggle({
  label,
  checked,
  onChange,
  disabled = false,
  title,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium outline-none transition-colors disabled:opacity-40',
        checked
          ? 'border-[color-mix(in_srgb,var(--htk-signal)_40%,transparent)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
          : 'border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
      )}
    >
      <StatusDot
        color={checked ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'}
        size={5}
      />
      {label}
    </button>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: { value: T; label: string; icon?: ReactNode; title?: string }[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'inline-flex h-7 shrink-0 items-center rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-0.5',
        className,
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.title}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            'inline-flex h-6 items-center gap-1 rounded-[3px] px-2 text-[11px] outline-none transition-colors',
            value === option.value
              ? 'bg-[var(--htk-raised)] text-[var(--htk-text-primary)]'
              : 'text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]',
          )}
        >
          {option.icon}
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function SectionTitle({
  title,
  description,
  right,
  className,
}: {
  title: string;
  description?: string;
  right?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'mb-2 flex min-w-0 items-center gap-2 border-b border-[var(--htk-hairline)] pb-1.5',
        className,
      )}
    >
      <span className="shrink-0 text-[11px] font-semibold uppercase tracking-[0.5px] text-[var(--htk-text-secondary)]">
        {title}
      </span>
      {description ? (
        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {description}
        </span>
      ) : (
        <span className="min-w-0 flex-1" />
      )}
      {right}
    </div>
  );
}

export function Note({
  tone = 'tertiary',
  children,
  className,
}: {
  tone?: 'tertiary' | 'danger' | 'warn' | 'signal';
  children: ReactNode;
  className?: string;
}) {
  const toneClass =
    tone === 'danger'
      ? 'text-[var(--htk-danger)]'
      : tone === 'warn'
        ? 'text-[var(--htk-warn)]'
        : tone === 'signal'
          ? 'text-[var(--htk-signal)]'
          : 'text-[var(--htk-text-tertiary)]';
  return (
    <div
      className={cn(
        'mt-1 whitespace-pre-wrap break-words font-mono text-[10.5px] leading-4',
        toneClass,
        className,
      )}
    >
      {children}
    </div>
  );
}
