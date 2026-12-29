import { forwardRef, type HTMLAttributes } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { ExchangeRow } from '@shared/contract';
import { MethodPill } from '@/components/htk/MethodPill';
import { formatBytes, formatTime, splitUrl, statusTone } from '@/lib/format';
import { SizeHover, TimingHover } from '@/components/htk/ResponseMeta';
import { exchangeSizes, exchangeTiming } from '@/lib/response-insights';
import { headerValueOf } from '@/lib/capture-request';
import { cn } from '@/lib/utils';

function mqttLike(row: ExchangeRow): boolean {
  const protocol = row.httpVersion.toLowerCase();
  return protocol === 'mqtt' || protocol === 'mqtts';
}

function wsLike(row: ExchangeRow): boolean {
  if (mqttLike(row)) return false;
  return (
    row.status === 101 ||
    headerValueOf(row.responseHeaders, 'upgrade')?.toLowerCase() === 'websocket'
  );
}

function protocolHint(row: ExchangeRow): { label: string; color: string } | null {
  if (mqttLike(row)) {
    return {
      label: row.httpVersion.toLowerCase() === 'mqtts' ? 'MQTTS' : 'MQTT',
      color: 'var(--htk-info)',
    };
  }
  if (row.httpVersion.toLowerCase() === 'tls') {
    // Relayed unread: the phone app does not trust the HTK certificate.
    return { label: 'TLS', color: 'var(--htk-warn)' };
  }
  if (wsLike(row)) return { label: 'WS', color: 'var(--htk-info)' };
  const protocol = row.httpVersion.toLowerCase();
  if (protocol === 'h2' || protocol.startsWith('http/2')) return { label: 'H2', color: 'var(--htk-signal)' };
  if (protocol === 'h3' || protocol.startsWith('http/3')) return { label: 'H3', color: 'var(--htk-info)' };
  return null;
}

export interface CaptureRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'onSelect'> {
  row: ExchangeRow;
  selected: boolean;
  onSelect: () => void;
}

export const CaptureRow = forwardRef<HTMLDivElement, CaptureRowProps>(function CaptureRow(
  { row, selected, onSelect, className, onClick, ...rest },
  ref,
) {
  const parts = splitUrl(row.url);
  const hint = protocolHint(row);
  const unreadApp =
    row.httpVersion.toLowerCase() === 'tls'
      ? (headerValueOf(row.requestHeaders, 'x-htk-app') ?? 'this app')
      : null;
  const durationTone =
    row.durationMs > 400 ? 'var(--htk-warn)' : 'var(--htk-text-secondary)';
  const sizes = exchangeSizes(row);
  const timing = exchangeTiming(row);

  return (
    <div
      ref={ref}
      role="option"
      aria-selected={selected}
      {...rest}
      onClick={(event) => {
        onSelect();
        onClick?.(event);
      }}
      className={cn(
        'group relative flex h-7 w-full cursor-default items-center gap-0 border-b border-[color-mix(in_srgb,var(--htk-hairline)_55%,transparent)] pl-3 pr-1 text-left outline-none transition-colors duration-75',
        selected
          ? 'bg-[var(--htk-raised)]'
          : 'bg-[var(--htk-canvas)] hover:bg-[color-mix(in_srgb,var(--htk-raised)_60%,transparent)]',
        className,
      )}
    >
      {selected ? (
        <span className="absolute inset-y-0 left-0 w-[2px] bg-[var(--htk-signal)]" />
      ) : null}
      <span className="htk-numeric w-[92px] shrink-0 truncate text-[11px] text-[var(--htk-text-tertiary)]">
        {formatTime(row.startedAtUnixMs)}
      </span>
      <span className="flex w-[54px] shrink-0 items-center">
        <MethodPill method={row.method} />
      </span>
      <span className="w-[6px] shrink-0" />
      <span
        className="htk-numeric w-[48px] shrink-0 truncate text-[11px]"
        style={{ color: statusTone(row.status) }}
      >
        {row.status || '—'}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline truncate pr-1">
        {row.parentExchangeId ? (
          <span
            className="mr-1.5 shrink-0 rounded-[3px] border border-[color-mix(in_srgb,var(--htk-info)_30%,transparent)] bg-[color-mix(in_srgb,var(--htk-info)_12%,transparent)] px-1 py-px font-mono text-[8px] font-medium leading-none text-[var(--htk-info)]"
            title={`Pushed by ${row.parentExchangeId}`}
          >
            PUSH
          </span>
        ) : null}
        <span
          className="htk-data max-w-[50%] shrink-0 truncate text-[var(--htk-text-secondary)]"
          title={parts.host}
        >
          {parts.host || '(pending)'}
        </span>
        {unreadApp ? (
          <span
            className="min-w-0 flex-1 truncate pl-2 text-[11px] text-[var(--htk-warn)]"
            title="Android apps ignore certificates you install unless their developer allows it. For your own app, allow user certificates in a debug build."
          >
            Not readable: {unreadApp} doesn't trust the HTK certificate
          </span>
        ) : (
          <span className="htk-data min-w-0 flex-1 truncate text-[var(--htk-text-primary)]" title={row.url}>
            {parts.path}
          </span>
        )}
      </span>
      <span className="flex w-[46px] shrink-0 items-center gap-1 overflow-hidden font-mono text-[9px] uppercase">
        {hint ? (
          <span
            className="rounded-[2px] px-1 leading-[13px]"
            style={{
              color: hint.color,
              backgroundColor: `color-mix(in srgb, ${hint.color} 12%, transparent)`,
            }}
          >
            {hint.label}
          </span>
        ) : null}
        {row.tls ? (
          <span className="leading-[13px] text-[var(--htk-signal)]" title="TLS">
            TLS
          </span>
        ) : null}
      </span>
      <SizeHover
        sizes={sizes}
        className="htk-numeric w-[58px] shrink-0 justify-end truncate text-right text-[11px] text-[var(--htk-text-secondary)]"
      >
        {row.status ? formatBytes(sizes.responseTotal) : '—'}
      </SizeHover>
      <TimingHover
        totalMs={row.durationMs}
        timing={timing}
        className="htk-numeric w-[66px] shrink-0 justify-end truncate text-right text-[11px]"
      >
        <span style={{ color: durationTone }}>
          {row.durationMs ? `${Math.round(row.durationMs)} ms` : '—'}
        </span>
      </TimingHover>
      <button
        type="button"
        aria-label="Row actions"
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          event.currentTarget.parentElement?.dispatchEvent(
            new MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              clientX: rect.right - 4,
              clientY: rect.bottom + 2,
            }),
          );
        }}
        className={cn(
          'ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--htk-text-tertiary)] outline-none opacity-0 transition-opacity hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] focus-visible:opacity-100 group-hover:opacity-100',
          selected && 'opacity-100',
        )}
      >
        <MoreHorizontal size={12} />
      </button>
    </div>
  );
});
