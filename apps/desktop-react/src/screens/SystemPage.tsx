import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Globe,
  RefreshCw,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import type {
  DaemonState,
  SystemActionResult,
  SystemStatus,
} from '@shared/contract';
import { StatusDot } from '@/components/htk/StatusDot';
import { base64ToUtf8 } from '@/lib/team-bundle';
import { describeError } from '@/lib/stores';
import type { CaptureWorkspace } from '@/lib/use-capture';
import { cn } from '@/lib/utils';

export interface SystemPageProps {
  daemon: DaemonState | null;
  workspace?: CaptureWorkspace;
  onRestartDaemon: () => void;
}

function isLoopback(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function platformKind(platform: string | undefined): 'mac' | 'windows' | 'other' {
  const value = (platform ?? '').toLowerCase();
  if (value.includes('darwin') || value.includes('mac')) return 'mac';
  if (value.includes('win')) return 'windows';
  return 'other';
}

function busyLabel(platform: string | undefined): string {
  const kind = platformKind(platform);
  if (kind === 'mac') return 'Waiting for macOS authorisation…';
  if (kind === 'windows') return 'Waiting for Windows confirmation…';
  return 'Waiting for authorisation…';
}

function trustNote(platform: string | undefined): string {
  const kind = platformKind(platform);
  if (kind === 'windows') {
    return 'Proxy changes apply to the current Windows user. Trusting the CA shows the Windows Security Warning for the current user store.';
  }
  if (kind === 'mac') {
    return 'Proxy changes ask for administrator; certificate trust applies to your user.';
  }
  return 'Proxy and CA changes may require administrator authorisation.';
}

function actionableSystemMessage(
  raw: string,
  action: 'proxy' | 'trust' | 'untrust' | 'orphan',
  platform: string | undefined,
): string {
  const text = raw.trim();
  const lower = text.toLowerCase();
  const kind = platformKind(platform);
  if (kind === 'mac' && /(-128|user cancel|user canceled|cancelled|canceled|authorization was denied|not authorized)/.test(lower)) {
    return 'The macOS administrator prompt was cancelled or denied. Try again and approve the authorisation dialog (System Settings may also ask for your password).';
  }
  if (
    kind === 'mac' &&
    /(no user interaction was possible|interaction is not allowed|errsecinteractionnotallowed)/.test(lower)
  ) {
    return 'macOS refused to show the administrator prompt from this context. Run the action again from the app window; certificate trust for your user should not need admin rights.';
  }
  if (
    kind === 'windows' &&
    /(cancel|dismiss|denied|0x800b0109|security warning|not trusted|user declined)/.test(lower)
  ) {
    return `The Windows Security Warning was cancelled or the certificate was not trusted. Retry ${action === 'trust' ? 'Trust CA' : 'the action'} and confirm the security dialog for the Current User Root store.`;
  }
  if (lower.includes('ca certificate not found')) {
    return `${text} Start or restart the daemon so it can generate the capture CA, then refresh.`;
  }
  if (lower.includes('permission denied') || lower.includes('access is denied') || lower.includes('not permitted')) {
    return `${text} Check that your account can change system proxy settings and trust certificates for the current user.`;
  }
  if (!text) {
    if (action === 'orphan') {
      return 'Could not disable the system proxy. Disable it manually in your system network settings.';
    }
    if (action === 'trust') {
      return 'Could not trust the CA certificate. Try again and confirm the system prompt.';
    }
    if (action === 'untrust') {
      return 'Could not remove CA trust. Try again and confirm the system prompt if one appears.';
    }
    return 'Could not update the system proxy. Try again and confirm the system prompt.';
  }
  return text;
}

function resultMessage(
  result: SystemActionResult,
  fallback: string,
): { ok: boolean; message: string } {
  const ok = Boolean(result.ok);
  return {
    ok,
    message: result.message?.trim() || (ok ? '' : fallback),
  };
}

function Row({
  label,
  value,
  mono = true,
  trailing,
  trailingColor,
}: {
  label: string;
  value: string;
  mono?: boolean;
  trailing?: string;
  trailingColor?: string;
}) {
  return (
    <div className="grid grid-cols-[170px_1fr_auto] items-start gap-3 border-b border-[var(--htk-hairline)] px-3 py-2 last:border-b-0">
      <span className="text-[11px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        {label}
      </span>
      <span
        className={cn(
          'break-all text-[12px] text-[var(--htk-text-primary)]',
          mono && 'htk-data',
        )}
      >
        {value || '—'}
      </span>
      {trailing ? (
        <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          <StatusDot color={trailingColor ?? 'var(--htk-text-tertiary)'} size={5} />
          <span style={{ color: trailingColor ?? 'var(--htk-text-tertiary)' }}>
            {trailing}
          </span>
        </span>
      ) : null}
    </div>
  );
}

export function SystemPage({ daemon, workspace, onRestartDaemon }: SystemPageProps) {
  const [sysStatus, setSysStatus] = useState<SystemStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<
    'refresh' | 'proxy' | 'trust' | 'orphan' | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [restartStatus, setRestartStatus] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copiedTimer = useRef<number | null>(null);
  const restartTimer = useRef<number | null>(null);
  const online = daemon?.phase === 'connected';
  const daemonStatus = daemon?.status;

  const refreshSystem = useCallback(
    async (silent = false) => {
      const system = typeof window !== 'undefined' ? window.htk?.system : undefined;
      if (!system?.status) {
        setError('System integration is unavailable in this environment.');
        return;
      }
      if (!silent) {
        setLoading(true);
        setBusyAction((current) => current ?? 'refresh');
      }
      try {
        const status = await system.status(daemonStatus?.caPath);
        setSysStatus(status);
        setError(null);
      } catch (err) {
        setError(
          actionableSystemMessage(
            describeError(err),
            'proxy',
            sysStatus?.platform ?? navigator.platform,
          ),
        );
      } finally {
        setLoading(false);
        setBusyAction((current) => (current === 'refresh' ? null : current));
      }
    },
    [daemonStatus?.caPath, sysStatus?.platform],
  );

  useEffect(() => {
    void refreshSystem();
    // Refresh when the daemon connection/path changes.
  }, [refreshSystem, daemon?.phase]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshSystem(true);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [refreshSystem]);

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      if (restartTimer.current !== null) window.clearTimeout(restartTimer.current);
    },
    [],
  );

  const platform = sysStatus?.platform;
  const proxyMatches =
    Boolean(
      sysStatus?.proxyEnabled &&
        daemonStatus &&
        sysStatus.proxyHost === daemonStatus.proxyHost &&
        sysStatus.proxyPort === daemonStatus.proxyPort,
    );
  const proxyOn = proxyMatches;
  const orphanProxy = Boolean(
    !online && sysStatus?.proxyEnabled && isLoopback(sysStatus.proxyHost),
  );
  const caPath = sysStatus?.caPath || daemonStatus?.caPath || '';
  const caTrusted = sysStatus?.caTrusted === true;
  const proxyTarget = daemonStatus
    ? `${daemonStatus.proxyHost}:${daemonStatus.proxyPort}`
    : 'daemon not connected';
  const busy = busyAction !== null || loading;

  const showCopied = (field: string) => {
    setCopied(field);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(null), 1500);
  };

  const copyText = async (field: string, text: string) => {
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
    showCopied(field);
  };

  const toggleProxy = async () => {
    const system = typeof window !== 'undefined' ? window.htk?.system : undefined;
    if (!system?.setProxy || !daemonStatus) return;
    setError(null);
    setNotice(null);
    setBusyAction('proxy');
    try {
      const enabling = !proxyOn;
      const result = await system.setProxy(
        enabling,
        daemonStatus.proxyHost,
        daemonStatus.proxyPort,
      );
      if (!result.ok) {
        setError(
          actionableSystemMessage(
            result.message,
            'proxy',
            platform ?? navigator.platform,
          ),
        );
      } else {
        setNotice(
          result.message?.trim() ||
            (enabling
              ? `System proxy now points to ${proxyTarget}.`
              : 'System proxy disabled.'),
        );
      }
      if (result.status) setSysStatus(result.status);
      else await refreshSystem(true);
    } catch (err) {
      setError(
        actionableSystemMessage(
          describeError(err),
          'proxy',
          platform ?? navigator.platform,
        ),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const toggleTrust = async () => {
    const system = typeof window !== 'undefined' ? window.htk?.system : undefined;
    if (!system?.setCaTrust || !caPath) return;
    setError(null);
    setNotice(null);
    setBusyAction('trust');
    try {
      const trusting = !caTrusted;
      const result = await system.setCaTrust(trusting, caPath);
      if (!result.ok) {
        setError(
          actionableSystemMessage(
            result.message,
            trusting ? 'trust' : 'untrust',
            platform ?? navigator.platform,
          ),
        );
      } else {
        const message = resultMessage(
          result,
          trusting ? 'CA trusted.' : 'CA trust removed.',
        );
        setNotice(
          result.message?.trim() ||
            (trusting
              ? 'CA certificate trusted for the current user.'
              : 'CA certificate trust removed.'),
        );
        if (!message.ok && message.message) setError(message.message);
      }
      if (result.status) setSysStatus(result.status);
      else await refreshSystem(true);
    } catch (err) {
      setError(
        actionableSystemMessage(
          describeError(err),
          caTrusted ? 'untrust' : 'trust',
          platform ?? navigator.platform,
        ),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const disableOrphanProxy = async () => {
    const system = typeof window !== 'undefined' ? window.htk?.system : undefined;
    if (!system?.setProxy) return;
    setError(null);
    setNotice(null);
    setBusyAction('orphan');
    try {
      const result = await system.setProxy(
        false,
        sysStatus?.proxyHost || '127.0.0.1',
        sysStatus?.proxyPort || 8081,
      );
      if (!result.ok) {
        setError(
          actionableSystemMessage(
            result.message,
            'orphan',
            platform ?? navigator.platform,
          ),
        );
      } else {
        setNotice(result.message?.trim() || 'System proxy disabled.');
        if (result.status) setSysStatus(result.status);
        else await refreshSystem(true);
      }
    } catch (err) {
      setError(
        actionableSystemMessage(
          describeError(err),
          'orphan',
          platform ?? navigator.platform,
        ),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const caCertificate = async () => {
    const ca = typeof window !== 'undefined' ? window.htk?.ca : undefined;
    if (!ca?.getCertificate) {
      throw new Error('CA certificate export is unavailable.');
    }
    const result = await ca.getCertificate();
    return {
      path: result.path,
      pem: base64ToUtf8(result.pemBase64),
    };
  };

  const copyCaPem = async () => {
    setError(null);
    try {
      const cert = await caCertificate();
      await copyText('ca-pem', cert.pem);
    } catch (err) {
      setError(`Could not read the CA certificate: ${describeError(err)}`);
    }
  };

  const exportCa = async () => {
    setError(null);
    try {
      const cert = await caCertificate();
      const dialogs = typeof window !== 'undefined' ? window.htk?.dialogs : undefined;
      if (!dialogs?.saveText) throw new Error('File saving is unavailable.');
      const path = await dialogs.saveText('htk-ca.pem', cert.pem);
      if (path) setNotice(`Exported CA certificate to ${path}.`);
    } catch (err) {
      setError(`Could not export the CA certificate: ${describeError(err)}`);
    }
  };

  const restartDaemon = () => {
    if (restarting) return;
    setRestarting(true);
    setRestartStatus('Restarting the managed daemon…');
    onRestartDaemon();
    if (restartTimer.current !== null) window.clearTimeout(restartTimer.current);
    restartTimer.current = window.setTimeout(() => {
      setRestarting(false);
      setRestartStatus('Restart requested. The daemon state will update when it reconnects.');
    }, 2500);
  };

  const systemTrustNote = useMemo(() => trustNote(platform), [platform]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <ShieldCheck size={15} className="text-[var(--htk-signal)]" />
        <span className="text-[13px] font-semibold text-[var(--htk-text-primary)]">
          System setup
        </span>
        <span className="truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          Capture daemon, system proxy and HTTPS certificate
        </span>
        <button
          type="button"
          onClick={() => void refreshSystem()}
          disabled={busy}
          className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>

      {orphanProxy ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-[color-mix(in_srgb,var(--htk-warn)_30%,transparent)] bg-[color-mix(in_srgb,var(--htk-warn)_8%,transparent)] px-3 py-1.5">
          <StatusDot color="var(--htk-warn)" />
          <span className="flex-1 text-[12px] text-[var(--htk-text-primary)]">
            System proxy is on but the daemon is offline — browsing will fail
            until it is disabled.
          </span>
          <button
            type="button"
            onClick={() => void disableOrphanProxy()}
            disabled={busy}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2 text-[11px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
          >
            <X size={11} /> Disable proxy
          </button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-[820px] space-y-3 p-4">
          {error ? (
            <div className="rounded-lg border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-2 font-mono text-[11px] leading-5 text-[var(--htk-danger)]">
              {error}
            </div>
          ) : null}
          {notice ? (
            <div className="rounded-lg border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[var(--htk-signal-dim)] px-3 py-2 text-[11px] text-[var(--htk-signal)]">
              {notice}
            </div>
          ) : null}

          <section className="overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              Daemon process
            </div>
            <div className="flex items-center gap-2 px-3 pt-3">
              <StatusDot
                color={
                  restarting
                    ? 'var(--htk-warn)'
                    : online
                      ? 'var(--htk-signal)'
                      : 'var(--htk-text-tertiary)'
                }
                pulse={online && !restarting}
              />
              <span className="text-[13px] text-[var(--htk-text-primary)]">
                {restarting
                  ? 'Restarting'
                  : daemon?.message || 'Starting daemon…'}
              </span>
              <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {restarting ? 'Restarting' : daemon ? (online ? 'Running' : daemon.phase) : 'Offline'}
              </span>
            </div>
            <div className="mt-2">
              <Row
                label="Control endpoint"
                value={daemon ? `${daemon.host}:${daemon.port}` : ''}
              />
              <Row label="Proxy endpoint" value={proxyTarget} />
              <Row
                label="Ownership"
                value={
                  daemon?.owned
                    ? `managed pid ${daemon.pid ?? '—'}`
                    : 'external / not running'
                }
                mono={false}
              />
              <Row label="HTTP/3" value={daemonStatus?.h3Address ?? ''} />
              <Row label="Binary" value={daemon?.binaryPath ?? ''} />
              <Row label="Managed log" value={daemon?.logPath ?? ''} />
              <Row label="Error" value={daemon?.error ?? ''} mono={false} />
            </div>
            {restartStatus ? (
              <div className="border-t border-[var(--htk-hairline)] px-3 py-1.5 font-mono text-[10px] text-[var(--htk-text-secondary)]">
                {restartStatus}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2 px-3 py-2">
              <button
                type="button"
                onClick={restartDaemon}
                disabled={restarting}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
              >
                <RefreshCw size={12} className={restarting ? 'animate-spin' : ''} />
                {restarting ? 'Restarting…' : 'Restart daemon'}
              </button>
              {workspace ? (
                <button
                  type="button"
                  onClick={() => void workspace.newSession()}
                  disabled={workspace.sessionBusy}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2.5 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                >
                  <Terminal size={12} /> New capture session
                </button>
              ) : null}
              {daemonStatus ? (
                <button
                  type="button"
                  onClick={() =>
                    void copyText(
                      'proxy',
                      `${daemonStatus.proxyHost}:${daemonStatus.proxyPort}`,
                    )
                  }
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2.5 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                >
                  {copied === 'proxy' ? <Check size={12} /> : <Copy size={12} />}
                  {copied === 'proxy' ? 'Copied' : 'Copy proxy endpoint'}
                </button>
              ) : null}
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              System proxy
            </div>
            <div className="space-y-2 p-3">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-[var(--htk-text-primary)]">
                  System proxy
                </span>
                <span className="ml-auto inline-flex items-center gap-1.5 font-mono text-[11px]" style={{ color: proxyOn ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)' }}>
                  <StatusDot
                    color={proxyOn ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'}
                    size={5}
                  />
                  {proxyOn ? 'On' : sysStatus?.proxyEnabled ? 'On (different target)' : 'Off'}
                </span>
              </div>
              <div className="htk-data break-all text-[11px] text-[var(--htk-text-tertiary)]">
                {sysStatus?.proxyService
                  ? `${sysStatus.proxyService} · ${proxyTarget}`
                  : `No active network service found · ${proxyTarget}`}
              </div>
              {sysStatus?.proxyEnabled && !proxyMatches ? (
                <div className="text-[11px] leading-5 text-[var(--htk-warn)]">
                  Current system proxy: {sysStatus.proxyHost}:{sysStatus.proxyPort}
                  {sysStatus.proxyService ? ` (${sysStatus.proxyService})` : ''}. Point
                  it at the HTK proxy to capture traffic.
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => void toggleProxy()}
                disabled={busy || !daemonStatus || !sysStatus?.proxyService || !online}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] outline-none disabled:opacity-40',
                  proxyOn
                    ? 'border-[var(--htk-border-strong)] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]'
                    : 'border-[var(--htk-signal)] bg-[var(--htk-signal)] font-medium text-[#0a0b0d] hover:brightness-95',
                )}
              >
                {proxyOn ? <X size={12} /> : <Globe size={12} />}
                {busyAction === 'proxy'
                  ? 'Updating…'
                  : proxyOn
                    ? 'Disable'
                    : 'Enable'}
              </button>
              {sysStatus?.detail ? (
                <div className="text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
                  {sysStatus.detail}
                </div>
              ) : null}
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              HTTPS certificate
            </div>
            <div className="space-y-2 p-3">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-[var(--htk-text-primary)]">
                  HTTPS certificate
                </span>
                <span
                  className="ml-auto inline-flex items-center gap-1.5 font-mono text-[11px]"
                  style={{
                    color: caTrusted ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)',
                  }}
                >
                  <StatusDot
                    color={caTrusted ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'}
                    size={5}
                  />
                  {caTrusted ? 'Trusted' : 'Not trusted'}
                </span>
              </div>
              <div className="htk-data break-all text-[11px] text-[var(--htk-text-tertiary)]">
                {caPath || 'CA path unavailable'}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void toggleTrust()}
                  disabled={busy || !caPath}
                  className={cn(
                    'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] outline-none disabled:opacity-40',
                    caTrusted
                      ? 'border-[var(--htk-border-strong)] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]'
                      : 'border-[var(--htk-signal)] bg-[var(--htk-signal)] font-medium text-[#0a0b0d] hover:brightness-95',
                  )}
                >
                  {caTrusted ? <X size={12} /> : <ShieldCheck size={12} />}
                  {busyAction === 'trust'
                    ? 'Updating…'
                    : caTrusted
                      ? 'Remove trust'
                      : 'Trust CA'}
                </button>
                <button
                  type="button"
                  disabled={!caPath}
                  onClick={() => void copyText('ca-path', caPath)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                >
                  {copied === 'ca-path' ? <Check size={11} /> : <Copy size={11} />}
                  {copied === 'ca-path' ? 'Copied' : 'Copy CA path'}
                </button>
                <button
                  type="button"
                  onClick={() => void copyCaPem()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                >
                  {copied === 'ca-pem' ? <Check size={11} /> : <Copy size={11} />}
                  {copied === 'ca-pem' ? 'Copied' : 'Copy CA PEM'}
                </button>
                <button
                  type="button"
                  onClick={() => void exportCa()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                >
                  <Download size={11} /> Export CA
                </button>
              </div>
            </div>
          </section>

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
            <span className="flex-1 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
              {systemTrustNote}
            </span>
            {busy ? (
              <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {busyLabel(platform)}
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => void refreshSystem()}
              disabled={busy}
              className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
            >
              <RefreshCw size={11} /> Refresh
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
