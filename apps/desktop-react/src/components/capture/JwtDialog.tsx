import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { JwtToken, JwtValidity } from '@/lib/capture-request';
import { ActionButton, CaptureDialog } from './ui';
import { cn } from '@/lib/utils';

function validityColor(validity: JwtValidity): string {
  switch (validity) {
    case 'valid':
      return 'var(--htk-signal)';
    case 'noExpiry':
      return 'var(--htk-info)';
    case 'notYetValid':
      return 'var(--htk-warn)';
    case 'expired':
      return 'var(--htk-danger)';
  }
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        {label}
      </span>
      <span className="max-w-[260px] truncate font-mono text-[11px] text-[var(--htk-text-primary)]" title={value}>
        {value}
      </span>
    </span>
  );
}

export function JwtDialog({ token, onClose }: { token: JwtToken; onClose: () => void }) {
  const [payload, setPayload] = useState(true);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  const now = Date.now();
  const validity = token.validityAt(now);
  const color = validityColor(validity);
  const text = payload ? token.prettyPayload() : token.prettyHeader();

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard failure
    }
  };

  return (
    <CaptureDialog
      title="JWT"
      subtitle="Decoded locally; signatures are not verified. Treat claims as untrusted data."
      onClose={onClose}
      className="w-[780px]"
    >
      <div className="flex min-h-0 flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="inline-flex h-[20px] items-center rounded-sm px-2 font-mono text-[10px] font-medium"
            style={{
              color,
              backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)`,
              border: `1px solid color-mix(in srgb, ${color} 35%, transparent)`,
            }}
          >
            {token.expiryLabel(now)}
          </span>
          <Fact label="alg" value={token.algorithm ?? '—'} />
          <Fact label="typ" value={token.type ?? '—'} />
          {token.issuer ? <Fact label="iss" value={token.issuer} /> : null}
          {token.subject ? <Fact label="sub" value={token.subject} /> : null}
          {token.audience.length > 0 ? <Fact label="aud" value={token.audience.join(', ')} /> : null}
          {token.scopes.length > 0 ? <Fact label="scope" value={token.scopes.join(' ')} /> : null}
          {token.tokenId ? <Fact label="jti" value={token.tokenId} /> : null}
        </div>
        <div className="flex items-center gap-3">
          {(['header', 'payload'] as const).map((tab) => {
            const active = (tab === 'payload') === payload;
            return (
              <button
                key={tab}
                type="button"
                onClick={() => setPayload(tab === 'payload')}
                className={cn(
                  'relative pb-1.5 font-mono text-[11px] font-medium outline-none transition-colors',
                  active ? 'text-[var(--htk-text-primary)]' : 'text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]',
                )}
              >
                {tab === 'payload' ? 'Payload' : 'Header'}
                {active ? (
                  <span className="absolute inset-x-0 bottom-0 h-px bg-[var(--htk-signal)]" />
                ) : null}
              </button>
            );
          })}
          <div className="ml-auto">
            <ActionButton kind="outline" onClick={() => void copy()}>
              {copied ? <Check size={11} /> : <Copy size={11} />}
              {copied ? 'Copied' : `Copy ${payload ? 'payload' : 'header'}`}
            </ActionButton>
          </div>
        </div>
        <div className="min-h-[260px] max-h-[52vh] overflow-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
          <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">{text}</pre>
        </div>
      </div>
    </CaptureDialog>
  );
}
