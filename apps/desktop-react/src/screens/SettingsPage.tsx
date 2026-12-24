import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import {
  Check,
  CircleDashed,
  Copy,
  Monitor,
  Moon,
  RefreshCw,
  Smartphone,
  Sun,
  Terminal,
} from 'lucide-react';
import type { AppInfo, DaemonState } from '@shared/contract';
import { Hairline } from '@/components/htk/Hairline';
import { StatusDot } from '@/components/htk/StatusDot';
import type { CaptureWorkspace } from '@/lib/use-capture';
import { cn } from '@/lib/utils';

function Row({
  label,
  value,
  mono = true,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="grid grid-cols-[160px_1fr] items-start gap-3 border-b border-[var(--htk-hairline)] px-3 py-2 last:border-b-0">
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
    </div>
  );
}

function SectionCard({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        {title}
      </div>
      {children}
    </section>
  );
}

export function SettingsPage({
  daemon,
  onRestartDaemon,
}: {
  daemon: DaemonState | null;
  onRestartDaemon: () => void;
}) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
    void window.htk.app.info().then(setInfo).catch(() => undefined);
  }, []);

  const status = daemon?.status;
  return (
    <div className="h-full overflow-auto bg-[var(--htk-canvas)]">
      <div className="mx-auto max-w-[920px] space-y-4 p-4">
        <header>
          <h1 className="font-display text-[22px] font-semibold leading-7 tracking-[-0.4px] text-[var(--htk-text-primary)]">
            Settings
          </h1>
          <p className="mt-1 text-[12px] text-[var(--htk-text-secondary)]">
            React + Electron migration workspace · design tokens from Obsidian &
            Signal
          </p>
        </header>

        <SectionCard title="Appearance">
          <div className="flex flex-wrap items-center gap-2 p-3">
            {[
              { value: 'system', label: 'System', icon: <Monitor size={13} /> },
              { value: 'dark', label: 'Dark', icon: <Moon size={13} /> },
              { value: 'light', label: 'Light', icon: <Sun size={13} /> },
            ].map((option) => {
              const active = mounted && theme === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setTheme(option.value)}
                  className={cn(
                    'inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-[12px] outline-none transition-colors',
                    active
                      ? 'border-[var(--htk-signal)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                      : 'border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
                  )}
                >
                  {option.icon}
                  {option.label}
                </button>
              );
            })}
            <span className="ml-auto font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              React UI: localStorage · Flutter parity target: ~/.htk/ui.json
            </span>
          </div>
        </SectionCard>

        <SectionCard title="Daemon">
          <Row
            label="State"
            value={
              daemon
                ? `${daemon.phase}${daemon.owned ? ' (owned)' : ''} · ${daemon.host}:${daemon.port}`
                : 'not connected'
            }
            mono={false}
          />
          <Row label="Message" value={daemon?.message ?? ''} mono={false} />
          <Row label="Proxy" value={status ? `${status.proxyHost}:${status.proxyPort}` : ''} />
          <Row label="HTTP/3" value={status?.h3Address ?? ''} />
          <Row label="CA certificate" value={status?.caPath ?? ''} />
          <Row label="Store" value={status?.storePath ?? ''} />
          <Row label="Binary" value={daemon?.binaryPath ?? ''} />
          <Row label="Managed log" value={daemon?.logPath ?? ''} />
          <div className="flex items-center gap-2 px-3 py-2">
            <button
              type="button"
              onClick={onRestartDaemon}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)]"
            >
              <RefreshCw size={12} />
              Restart daemon
            </button>
            {status?.caPath ? (
              <button
                type="button"
                onClick={() => void navigator.clipboard.writeText(status.caPath)}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2.5 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
              >
                <Copy size={12} />
                Copy CA path
              </button>
            ) : null}
          </div>
        </SectionCard>

        <SectionCard title="About">
          <Row label="App" value={info ? `${info.name} ${info.version}` : ''} />
          <Row label="Platform" value={info?.platform ?? ''} />
          <Row label="Electron" value={info?.electron ?? ''} />
          <Row label="Chromium" value={info?.chrome ?? ''} />
          <Row label="Node" value={info?.node ?? ''} />
          <Row label="Data directory" value={info?.dataDirectory ?? ''} />
        </SectionCard>

        <MigrationStatus />
      </div>
    </div>
  );
}

function MigrationStatus() {
  const done = [
    'Electron shell + preload IPC contract',
    'Daemon supervisor (adopt/spawn/restart/stop) over gRPC',
    'Obsidian & Signal tokens, Inter/JetBrains Mono fonts',
    'BeUI command palette, tabs, tooltips, theme toggle',
    'Live capture list, filters, body/header/overview inspector',
    'API collections, request builder, send, response inspector',
    'Rules document load/apply',
    'Paused request list, continue/abort',
  ];
  const next = [
    'Monaco editors + JSON tree + gRPC/GraphQL workspaces',
    'API environments, secrets, history reopen, imports, runner',
    'Structured rules editor, mocks, breakpoints edit-before-continue',
    'System proxy + CA trust native integration',
    'Devices pairing, plugins, team bundles, HAR import',
    'macOS/Windows packaging with bundled htk daemon',
  ];
  return (
    <SectionCard title="React migration status">
      <div className="grid gap-4 p-3 md:grid-cols-2">
        <div>
          <div className="mb-2 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-signal)]">
            Ported in this slice
          </div>
          <ul className="space-y-1.5">
            {done.map((item) => (
              <li key={item} className="flex items-start gap-2 text-[12px] text-[var(--htk-text-secondary)]">
                <Check size={13} className="mt-0.5 shrink-0 text-[var(--htk-signal)]" />
                {item}
              </li>
            ))}
          </ul>
        </div>
        <div>
          <div className="mb-2 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Next slices
          </div>
          <ul className="space-y-1.5">
            {next.map((item) => (
              <li key={item} className="flex items-start gap-2 text-[12px] text-[var(--htk-text-tertiary)]">
                <CircleDashed size={13} className="mt-0.5 shrink-0" />
                {item}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </SectionCard>
  );
}

export function SystemPage({
  daemon,
  workspace,
  onRestartDaemon,
}: {
  daemon: DaemonState | null;
  workspace: CaptureWorkspace;
  onRestartDaemon: () => void;
}) {
  const status = daemon?.status;
  const online = daemon?.phase === 'connected';
  return (
    <div className="h-full overflow-auto bg-[var(--htk-canvas)]">
      <div className="mx-auto max-w-[820px] space-y-4 p-4">
        <header>
          <h1 className="font-display text-[22px] font-semibold leading-7 tracking-[-0.4px] text-[var(--htk-text-primary)]">
            System setup
          </h1>
          <p className="mt-1 text-[12px] text-[var(--htk-text-secondary)]">
            Capture daemon, system proxy and HTTPS certificate
          </p>
        </header>
        <SectionCard title="Daemon process">
          <div className="flex items-center gap-2 px-3 pt-3">
            <StatusDot
              color={online ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'}
              pulse={online}
            />
            <span className="text-[13px] text-[var(--htk-text-primary)]">
              {daemon?.message || 'Starting daemon…'}
            </span>
          </div>
          <Row
            label="Control endpoint"
            value={daemon ? `${daemon.host}:${daemon.port}` : ''}
          />
          <Row label="Proxy endpoint" value={status ? `${status.proxyHost}:${status.proxyPort}` : ''} />
          <Row label="Ownership" value={daemon?.owned ? `managed pid ${daemon.pid ?? '—'}` : 'external / not running'} mono={false} />
          <div className="flex items-center gap-2 px-3 py-2">
            <button
              type="button"
              onClick={onRestartDaemon}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)]"
            >
              <RefreshCw size={12} /> Restart daemon
            </button>
            <button
              type="button"
              onClick={() => void workspace.newSession()}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2.5 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            >
              <Terminal size={12} /> New capture session
            </button>
          </div>
        </SectionCard>
        <SectionCard title="System proxy & CA trust">
          <div className="p-3 text-[12px] leading-5 text-[var(--htk-text-secondary)]">
            Configure clients to use{' '}
            <span className="htk-data text-[var(--htk-text-primary)]">
              {status ? `${status.proxyHost}:${status.proxyPort}` : '127.0.0.1:8081'}
            </span>{' '}
            and trust the capture CA at{' '}
            <span className="htk-data text-[var(--htk-text-primary)]">
              {status?.caPath || '~/.htk/ca/ca.pem'}
            </span>
            .
          </div>
          <div className="border-t border-[var(--htk-hairline)] px-3 py-2 text-[11px] text-[var(--htk-text-tertiary)]">
            Native system-proxy toggles (macOS <span className="font-mono">networksetup</span>,
            Windows WinINet registry) and CA trust install are queued for the
            System migration slice.
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

export function DevicesPage() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--htk-canvas)] p-8 text-center">
      <Smartphone size={24} className="text-[var(--htk-text-tertiary)]" />
      <h1 className="text-[15px] font-semibold text-[var(--htk-text-primary)]">
        Devices
      </h1>
      <p className="max-w-[360px] text-[12px] leading-5 text-[var(--htk-text-secondary)]">
        Companion pairing and remote capture are not ported to the React shell
        yet. The daemon RPCs are already available through Electron main for the
        next slice.
      </p>
    </div>
  );
}
