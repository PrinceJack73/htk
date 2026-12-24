import { useMemo, useState } from 'react';
import { Braces, FileJson, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import {
  jwtSignatureStatus,
  parseJwt,
  verifyJwtHmac,
  type JwtSignatureStatus,
  type JwtToken,
  type JwtValidity,
} from '@/lib/share';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { CopyButton, DialogShell, StatusLine } from './DialogShell';
import { cn } from '@/lib/utils';

export interface JwtDetailsDialogProps {
  open?: boolean;
  token: JwtToken | string;
  onClose: () => void;
  now?: Date;
  /** Optional HMAC secret for verifying HS256/384/512 tokens locally. */
  verificationSecret?: string;
}

const validityTone: Record<JwtValidity, 'success' | 'warn' | 'danger' | 'info'> = {
  valid: 'success',
  noExpiry: 'info',
  notYetValid: 'warn',
  expired: 'danger',
};

const validityLabel: Record<JwtValidity, string> = {
  valid: 'Valid',
  noExpiry: 'No expiry',
  notYetValid: 'Not yet valid',
  expired: 'Expired',
};

const signatureLabel: Record<JwtSignatureStatus, string> = {
  verified: 'Signature verified (HMAC)',
  invalid: 'Signature invalid',
  unverified: 'Signature present — not verified locally',
  unsecured: 'Unsecured token (alg: none)',
  missing: 'No signature segment',
};

export function JwtDetailsDialog({
  open = true,
  token: tokenInput,
  onClose,
  now = new Date(),
  verificationSecret,
}: JwtDetailsDialogProps) {
  const token = useMemo(
    () => (typeof tokenInput === 'string' ? parseJwt(tokenInput) : tokenInput),
    [tokenInput],
  );
  const [tab, setTab] = useState<'payload' | 'header'>('payload');
  const [verified, setVerified] = useState<JwtSignatureStatus | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  const verify = async () => {
    if (!token || !verificationSecret) return;
    setVerifyError(null);
    try {
      const next = await verifyJwtHmac(token, verificationSecret);
      setVerified(next);
    } catch (error) {
      setVerifyError(error instanceof Error ? error.message : String(error));
    }
  };

  if (!token) {
    return (
      <DialogShell
        open={open}
        title="JWT"
        subtitle="invalid token"
        icon={<ShieldAlert size={16} />}
        onClose={onClose}
        widthClass="w-full max-w-[560px]"
      >
        <StatusLine tone="danger">
          This value is not a decodable JWT. Expected three base64url segments
          with JSON header and payload.
        </StatusLine>
      </DialogShell>
    );
  }

  const validity = token.validityAt(now);
  const signature = verified ?? jwtSignatureStatus(token);
  const tone = validityTone[validity];

  return (
    <DialogShell
      open={open}
      title="JWT"
      icon={<ShieldCheck size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[840px]"
      subtitle={
        <span
          className={cn(
            'rounded-full border px-2 py-0.5 font-mono text-[10px]',
            tone === 'success' &&
              'border-[color-mix(in_srgb,var(--htk-signal)_40%,transparent)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]',
            tone === 'danger' &&
              'border-[color-mix(in_srgb,var(--htk-danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_10%,transparent)] text-[var(--htk-danger)]',
            tone === 'warn' &&
              'border-[color-mix(in_srgb,var(--htk-warn)_40%,transparent)] text-[var(--htk-warn)]',
            tone === 'info' &&
              'border-[color-mix(in_srgb,var(--htk-info)_40%,transparent)] text-[var(--htk-info)]',
          )}
        >
          {validityLabel[validity]} · {token.expiryLabel(now)}
        </span>
      }
      footer={
        <>
          <CopyButton
            text={tab === 'payload' ? token.prettyPayload() : token.prettyHeader()}
            label={`Copy ${tab === 'payload' ? 'payload' : 'header'}`}
          />
          <CopyButton text={token.raw} label="Copy raw token" variant="quiet" />
          <span className="ml-auto flex items-center gap-1 text-[11px] text-[var(--htk-text-tertiary)]">
            {signature === 'verified' ? (
              <ShieldCheck size={12} className="text-[var(--htk-signal)]" />
            ) : (
              <ShieldQuestion size={12} />
            )}
            {signatureLabel[signature]}
          </span>
        </>
      }
    >
      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
        <Fact name="alg" value={token.algorithm ?? '—'} />
        <Fact name="typ" value={token.type ?? '—'} />
        {token.issuer ? <Fact name="iss" value={token.issuer} /> : null}
        {token.subject ? <Fact name="sub" value={token.subject} /> : null}
        {token.audience.length ? <Fact name="aud" value={token.audience.join(', ')} /> : null}
        {token.scopes.length ? <Fact name="scope" value={token.scopes.join(' ')} /> : null}
        {token.tokenId ? <Fact name="jti" value={token.tokenId} /> : null}
        {token.issuedAt ? <Fact name="iat" value={token.issuedAt.toISOString()} /> : null}
        {token.notBefore ? <Fact name="nbf" value={token.notBefore.toISOString()} /> : null}
        {token.expiresAt ? <Fact name="exp" value={token.expiresAt.toISOString()} /> : null}
      </div>

      {verificationSecret ? (
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            onClick={() => void verify()}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]"
          >
            Verify HMAC signature
          </button>
          {verifyError ? <StatusLine tone="danger">{verifyError}</StatusLine> : null}
        </div>
      ) : null}

      <div className="mt-3">
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as 'header' | 'payload')}
          variant="underline"
          icons="selected"
          className="inline-flex max-w-full min-w-0"
        >
          <TabsList
            className="border-b border-[var(--htk-hairline)] bg-transparent px-0"
            wrapperClassName="shrink-0"
          >
            <TabsTrigger
              value="header"
              icon={<FileJson size={11} />}
              className="h-8 min-h-0 px-2 pb-0 pt-0 text-[12px] capitalize"
            >
              header
            </TabsTrigger>
            <TabsTrigger
              value="payload"
              icon={<Braces size={11} />}
              className="h-8 min-h-0 px-2 pb-0 pt-0 text-[12px] capitalize"
            >
              payload
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-[1fr_260px]">
        <pre className="htk-data min-h-[260px] overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3 text-[12px] text-[var(--htk-text-primary)]">
          {tab === 'payload' ? token.prettyPayload() : token.prettyHeader()}
        </pre>
        <div className="min-h-[260px] overflow-auto rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2">
          <div className="px-1 pb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            {tab === 'payload' ? 'Claims' : 'Header fields'}
          </div>
          <div className="divide-y divide-[var(--htk-hairline)]">
            {Object.entries(tab === 'payload' ? token.payload : token.header).map(
              ([key, value]) => (
                <div key={key} className="py-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                      {key}
                    </span>
                    <CopyButton
                      text={typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
                      label=""
                      copiedLabel="✓"
                      variant="quiet"
                    />
                  </div>
                  <div className="htk-data break-all text-[11px] text-[var(--htk-text-primary)]">
                    {typeof value === 'string' ? value : JSON.stringify(value)}
                  </div>
                </div>
              ),
            )}
          </div>
        </div>
      </div>

      <div className="mt-3 grid gap-2 text-[11px] leading-5 text-[var(--htk-text-tertiary)] sm:grid-cols-2">
        <div>
          <span className="font-medium text-[var(--htk-text-secondary)]">Signature:</span>{' '}
          {signatureLabel[signature]}.{' '}
          {token.algorithm === 'none'
            ? 'Tokens with alg=none carry no cryptographic protection.'
            : 'Decoded locally; treat claims as untrusted data until the issuer verifies the token.'}
        </div>
        <div>
          <span className="font-medium text-[var(--htk-text-secondary)]">Expiry:</span>{' '}
          {token.expiresAt
            ? `${token.expiresAt.toISOString()} (${token.expiryLabel(now)})`
            : 'No exp claim present.'}
          {token.notBefore ? ` · nbf ${token.notBefore.toISOString()}` : ''}
        </div>
      </div>
    </DialogShell>
  );
}

function Fact({ name, value }: { name: string; value: string }) {
  return (
    <div className="flex min-w-0 items-baseline gap-1.5">
      <span className="text-[10px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        {name}
      </span>
      <span className="htk-data max-w-[260px] truncate text-[11px] text-[var(--htk-text-primary)]">
        {value}
      </span>
    </div>
  );
}
