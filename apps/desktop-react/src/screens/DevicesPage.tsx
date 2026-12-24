import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wifi,
} from 'lucide-react';
import type {
  DaemonState,
  PairedDeviceRow,
  PairingOfferRow,
  RemoteStatusRow,
} from '@shared/contract';
import { StatusDot } from '@/components/htk/StatusDot';
import { describeError } from '@/lib/stores';
import { cn } from '@/lib/utils';

export const defaultRemoteListen = '0.0.0.0:8091';

export interface DevicesPageProps {
  connected?: boolean;
  daemon?: DaemonState | null;
  now?: () => Date;
}

function decodeBase64Bytes(base64: string): Uint8Array {
  try {
    const binary = atob(base64.replace(/\s+/g, ''));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array();
  }
}

function fingerprintHex(base64: string): string {
  return Array.from(decodeBase64Bytes(base64))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function normalizeFingerprint(value: string): string {
  return value.replace(/[\s:]/g, '').toLowerCase();
}

function isValidFingerprint(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(normalizeFingerprint(value));
}

function displayFingerprint(value: string): string {
  const hex = normalizeFingerprint(value).toUpperCase();
  if (!hex) return '';
  const parts: string[] = [];
  for (let i = 0; i < hex.length; i += 2) parts.push(hex.slice(i, i + 2));
  return parts.join(':');
}

function formatHostPort(host: string, port: number): string {
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${bracketed}:${port}`;
}

function encodePairingLink(offer: PairingOfferRow): string | null {
  const fingerprint = normalizeFingerprint(
    fingerprintHex(offer.hostCertificateFingerprintBase64),
  );
  const host = offer.host.trim();
  if (
    !host ||
    offer.port <= 0 ||
    !offer.pairingId.trim() ||
    !offer.code.trim() ||
    !isValidFingerprint(fingerprint)
  ) {
    return null;
  }
  const params = new URLSearchParams({
    host,
    port: String(offer.port),
    id: offer.pairingId.trim(),
    code: offer.code.trim(),
    fp: fingerprint,
  });
  return `htk://pair?${params.toString()}`;
}

function formatCountdown(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const rest = safe % 60;
  const two = (value: number) => String(value).padStart(2, '0');
  if (hours > 0) return `${hours}:${two(minutes)}:${two(rest)}`;
  return `${minutes}:${two(rest)}`;
}

function listenProblem(raw: string): string | null {
  const text = raw.trim();
  if (!text) return 'Enter an address to listen on.';
  const separator = text.lastIndexOf(':');
  if (separator <= 0 || separator === text.length - 1) {
    return `Use host:port, for example ${defaultRemoteListen}.`;
  }
  const portText = text.slice(separator + 1);
  if (!/^\d+$/.test(portText)) return 'The port must be a number.';
  const port = Number.parseInt(portText, 10);
  if (port < 1 || port > 65535) return 'The port must be between 1 and 65535.';
  return null;
}

function deviceName(device: PairedDeviceRow): string {
  const name = device.name.trim();
  if (name) return name;
  const id = device.id.trim();
  return id || 'this device';
}

function relativeTime(unixMs: number, now: Date): string {
  if (unixMs <= 0) return 'never';
  const delta = now.getTime() - unixMs;
  if (delta < 60_000) return 'just now';
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (delta < hour) return `${Math.floor(delta / minute)}m ago`;
  if (delta < day) return `${Math.floor(delta / hour)}h ago`;
  if (delta < 7 * day) return `${Math.floor(delta / day)}d ago`;
  const date = new Date(unixMs);
  const two = (value: number) => String(value).padStart(2, '0');
  return `on ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function DevicesPage({ connected: connectedProp, daemon, now }: DevicesPageProps) {
  const nowFn = now ?? (() => new Date());
  const connected =
    connectedProp ?? (daemon ? daemon.phase === 'connected' : true);
  const editable = connected && typeof window !== 'undefined' && Boolean(window.htk?.devices);
  const [listen, setListen] = useState(defaultRemoteListen);
  const [remote, setRemote] = useState<RemoteStatusRow | null>(null);
  const [pendingEnabled, setPendingEnabled] = useState(false);
  const [devices, setDevices] = useState<PairedDeviceRow[]>([]);
  const [loading, setLoading] = useState(editable);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);

  const [pairName, setPairName] = useState('My phone');
  const [pairKind, setPairKind] = useState('ios');
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [offer, setOffer] = useState<PairingOfferRow | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrFailed, setQrFailed] = useState(false);

  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [deviceNotice, setDeviceNotice] = useState<string | null>(null);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const copiedTimer = useRef<number | null>(null);
  const pairingBusyRef = useRef(false);

  const link = useMemo(() => (offer ? encodePairingLink(offer) : null), [offer]);
  const expired =
    offer !== null && offer.expiresAtUnixMs > 0 && secondsLeft <= 0;

  const showCopied = (field: string) => {
    setCopied(field);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(null), 1500);
  };

  const copy = async (field: string, text: string) => {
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

  const load = useCallback(
    async (silent = false) => {
      if (!editable) {
        setLoading(false);
        return;
      }
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const [status, paired] = await Promise.all([
          window.htk.devices.remoteStatus(),
          window.htk.devices.listDevices(),
        ]);
        setRemote(status);
        setPendingEnabled(status.enabled);
        if (status.listen.trim()) setListen(status.listen);
        setDevices(paired);
        setLoadError(null);
      } catch (err) {
        if (!silent) {
          setLoadError(`Could not load devices: ${describeError(err)}`);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [editable],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!editable) return undefined;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [editable, load]);

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (!offer) return undefined;
    const tick = () => {
      if (offer.expiresAtUnixMs <= 0) {
        setSecondsLeft(0);
        return;
      }
      const remaining = offer.expiresAtUnixMs - nowFn().getTime();
      const seconds = remaining <= 0 ? 0 : Math.ceil(remaining / 1000);
      setSecondsLeft(seconds);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [offer, nowFn]);

  useEffect(() => {
    let cancelled = false;
    setQrFailed(false);
    if (!link) {
      setQrDataUrl(null);
      return undefined;
    }
    void QRCode.toDataURL(link, {
      width: 164,
      margin: 0,
      color: { dark: '#10131A', light: '#FFFFFF' },
      errorCorrectionLevel: 'M',
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) {
          setQrDataUrl(null);
          setQrFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [link]);

  const saveRemote = async (override?: boolean) => {
    setRemoteError(null);
    setRemoteNotice(null);
    if (!editable) {
      setRemoteError('The daemon is offline.');
      return;
    }
    const target = override ?? pendingEnabled;
    const trimmed = listen.trim();
    const problem = listenProblem(trimmed);
    if (problem) {
      setRemoteError(problem);
      return;
    }
    if (remoteBusy) return;
    setRemoteBusy(true);
    try {
      const status = await window.htk.devices.setRemoteAccess(target, trimmed);
      setRemote(status);
      setPendingEnabled(status.enabled);
      if (status.listen.trim()) setListen(status.listen);
      if (status.error.trim()) {
        setRemoteError(status.error);
      } else {
        setRemoteNotice(
          status.enabled
            ? `Remote access is listening on ${status.listen}.`
            : 'Remote access is off.',
        );
      }
      if (!status.enabled) {
        setOffer(null);
        setQrDataUrl(null);
      }
    } catch (err) {
      setRemoteError(`Could not update remote access: ${describeError(err)}`);
    } finally {
      setRemoteBusy(false);
    }
  };

  const startPairing = async () => {
    if (pairingBusyRef.current) return;
    setPairingError(null);
    if (!editable) {
      setPairingError('The daemon is offline. Start it and try again.');
      return;
    }
    if (remote && !remote.enabled) {
      setPairingError(
        'Remote access is off. Turn it on and save before pairing a phone.',
      );
      return;
    }
    const name = pairName.trim() || 'Phone';
    const kind = pairKind.trim() || 'unknown';
    pairingBusyRef.current = true;
    setPairingBusy(true);
    try {
      const next = await window.htk.devices.beginPairing(name, kind);
      setOffer(next);
      setQrDataUrl(null);
      setQrFailed(false);
      setSecondsLeft(0);
    } catch (err) {
      setPairingError(`Could not start pairing: ${describeError(err)}`);
    } finally {
      pairingBusyRef.current = false;
      setPairingBusy(false);
    }
  };

  const revoke = async (device: PairedDeviceRow) => {
    if (!editable || revokeBusy) return;
    setRevokeBusy(true);
    setDeviceError(null);
    setDeviceNotice(null);
    const label = deviceName(device);
    try {
      await window.htk.devices.revokeDevice(device.id);
      setDevices((current) => current.filter((item) => item.id !== device.id));
      setRevokingId(null);
      setDeviceNotice(`Revoked ${label}. It must pair again to reconnect.`);
      if (remote) setRemote({ ...remote, pairedDevices: Math.max(0, remote.pairedDevices - 1) });
    } catch (err) {
      setDeviceError(`Could not revoke ${label}: ${describeError(err)}`);
    } finally {
      setRevokeBusy(false);
    }
  };

  const refreshDevices = async () => {
    if (!editable || devicesLoading) return;
    setDevicesLoading(true);
    setDeviceError(null);
    setDeviceNotice(null);
    try {
      const paired = await window.htk.devices.listDevices();
      setDevices(paired);
      setRevokingId(null);
    } catch (err) {
      setDeviceError(`Could not load paired devices: ${describeError(err)}`);
    } finally {
      setDevicesLoading(false);
    }
  };

  const currentNow = nowFn();
  const remoteListen = remote?.listen.trim() || listen.trim();
  const remoteFingerprint = remote
    ? displayFingerprint(fingerprintHex(remote.certificateFingerprintBase64))
    : '';
  const status = remote;
  const statusColor = !editable
    ? 'var(--htk-text-tertiary)'
    : status === null
      ? 'var(--htk-text-tertiary)'
      : status.error.trim()
        ? 'var(--htk-danger)'
        : status.enabled
          ? 'var(--htk-signal)'
          : 'var(--htk-text-tertiary)';
  const statusText = !editable
    ? 'Offline'
    : status === null
      ? 'Unknown'
      : status.error.trim()
        ? `Listener error: ${status.error}`
        : status.enabled
          ? `Listening on ${remoteListen}`
          : 'Off — phones cannot connect';
  const remoteOff = remote !== null && !remote.enabled;

  const offerFingerprint = offer
    ? displayFingerprint(fingerprintHex(offer.hostCertificateFingerprintBase64))
    : '';
  const offerEndpoint = offer
    ? offer.host.trim()
      ? formatHostPort(offer.host.trim(), offer.port)
      : 'Host not reported'
    : '';
  const expiry =
    !offer
      ? ''
      : offer.expiresAtUnixMs <= 0
        ? 'No expiry reported'
        : expired
          ? 'Expired — refresh for a new code'
          : `Expires in ${formatCountdown(secondsLeft)}`;
  const expiryColor =
    expired
      ? 'text-[var(--htk-danger)]'
      : secondsLeft > 0 && secondsLeft <= 60
        ? 'text-[var(--htk-warn)]'
        : 'text-[var(--htk-text-secondary)]';

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <Smartphone size={15} className="text-[var(--htk-signal)]" />
        <span className="text-[13px] font-semibold text-[var(--htk-text-primary)]">
          Devices
        </span>
        <span className="truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          Companion pairing and remote access
        </span>
        <button
          type="button"
          onClick={() => void load()}
          disabled={!editable || loading}
          className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-[820px] space-y-3 p-4">
          {!editable ? (
            <div className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--htk-warn)_50%,transparent)] bg-[var(--htk-surface)] p-3">
              <Wifi size={16} className="mt-0.5 shrink-0 text-[var(--htk-warn)]" />
              <span className="text-[12px] leading-5 text-[var(--htk-text-secondary)]">
                Daemon offline. Device management needs a running daemon; start
                it from Capture or System setup and try again.
              </span>
            </div>
          ) : null}

          {loadError ? (
            <div className="flex items-center gap-2 rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
              <Smartphone size={16} className="shrink-0 text-[var(--htk-danger)]" />
              <span className="flex-1 text-[12px] text-[var(--htk-danger)]">
                {loadError}
              </span>
              <button
                type="button"
                onClick={() => void load()}
                disabled={!editable}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)] disabled:opacity-40"
              >
                <RefreshCw size={12} /> Retry
              </button>
            </div>
          ) : null}

          <section className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-4">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-[var(--htk-text-primary)]">
                  Remote access
                </div>
                <div className="mt-0.5 text-[12px] leading-5 text-[var(--htk-text-tertiary)]">
                  Let paired phones reach this daemon over TLS. Off by default;
                  nothing listens until you enable it.
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={pendingEnabled}
                aria-label="Remote access"
                disabled={!editable || remoteBusy}
                onClick={() => setPendingEnabled((value) => !value)}
                className={cn(
                  'relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors outline-none disabled:opacity-40',
                  pendingEnabled
                    ? 'border-[var(--htk-signal)] bg-[var(--htk-signal-dim)]'
                    : 'border-[var(--htk-border-strong)] bg-[var(--htk-canvas)]',
                )}
              >
                <span
                  className={cn(
                    'inline-block h-3 w-3 rounded-full transition-transform',
                    pendingEnabled
                      ? 'translate-x-[15px] bg-[var(--htk-signal)]'
                      : 'translate-x-[2px] bg-[var(--htk-text-tertiary)]',
                  )}
                />
              </button>
            </div>

            <div className="mt-3">
              <label className="mb-1 block text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Listen address
              </label>
              <div className="flex items-start gap-2">
                <input
                  value={listen}
                  readOnly={!editable}
                  onChange={(event) => setListen(event.target.value)}
                  placeholder={defaultRemoteListen}
                  className="htk-data h-7 flex-1 rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)] disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => void saveRemote()}
                  disabled={!editable || remoteBusy}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
                >
                  {remoteBusy ? 'Saving…' : 'Save'}
                </button>
              </div>
            </div>

            <div className="mt-2 flex items-start gap-1.5">
              <span className="mt-1.5">
                <StatusDot color={statusColor} />
              </span>
              <span className="flex-1 font-mono text-[11px]" style={{ color: statusColor }}>
                {statusText}
              </span>
              <span className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                {loading
                  ? 'Loading…'
                  : `${devices.length} paired ${devices.length === 1 ? 'device' : 'devices'}`}
              </span>
            </div>
            {remoteError ? (
              <div className="mt-1 text-[12px] leading-5 text-[var(--htk-danger)]">
                {remoteError}
              </div>
            ) : null}
            {remoteNotice ? (
              <div className="mt-1 text-[12px] leading-5 text-[var(--htk-text-secondary)]">
                {remoteNotice}
              </div>
            ) : null}

            <div className="mt-3 border-t border-[var(--htk-hairline)] pt-3">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                TLS fingerprint
              </div>
              <div className="flex items-start gap-2">
                <div className="htk-data min-w-0 flex-1 break-all text-[11px] leading-5 text-[var(--htk-text-secondary)]">
                  {remoteFingerprint || 'Not reported'}
                </div>
                <button
                  type="button"
                  disabled={!remoteFingerprint}
                  onClick={() => void copy('remote-fp', remoteFingerprint)}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                >
                  {copied === 'remote-fp' ? <Check size={11} /> : <Copy size={11} />}
                  {copied === 'remote-fp' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          </section>

          <section className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-4">
            <div className="text-[13px] font-medium text-[var(--htk-text-primary)]">
              Pair a phone
            </div>
            <div className="mt-0.5 text-[12px] leading-5 text-[var(--htk-text-tertiary)]">
              Scan the QR code with the HTK companion, or enter the host, code
              and fingerprint by hand. Codes are single-use and expire.
            </div>
            {remoteOff ? (
              <div className="mt-2 flex items-center gap-2">
                <ShieldCheck size={14} className="shrink-0 text-[var(--htk-warn)]" />
                <span className="flex-1 text-[12px] text-[var(--htk-warn)]">
                  Remote access is off. Enable it above before pairing.
                </span>
                <button
                  type="button"
                  disabled={!editable || remoteBusy}
                  onClick={() => void saveRemote(true)}
                  className="inline-flex h-7 items-center rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)] disabled:opacity-40"
                >
                  Enable
                </button>
              </div>
            ) : null}

            {!offer ? (
              <div className="mt-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                      Device name
                    </span>
                    <input
                      value={pairName}
                      onChange={(event) => setPairName(event.target.value)}
                      placeholder="My phone"
                      disabled={!editable}
                      className="h-7 w-full rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)] disabled:opacity-50"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                      Kind
                    </span>
                    <select
                      value={pairKind}
                      onChange={(event) => setPairKind(event.target.value)}
                      disabled={!editable}
                      className="h-7 w-full rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-signal)] disabled:opacity-50"
                    >
                      <option value="ios">iOS</option>
                      <option value="android">Android</option>
                      <option value="desktop">Desktop</option>
                      <option value="other">Other</option>
                    </select>
                  </label>
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void startPairing()}
                    disabled={!editable || pairingBusy}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--htk-signal)] px-2.5 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95 disabled:opacity-40"
                  >
                    <Smartphone size={12} />
                    {pairingBusy ? 'Starting…' : 'Start pairing'}
                  </button>
                  {pairingError ? (
                    <span className="text-[12px] text-[var(--htk-danger)]">
                      {pairingError}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="mt-3 flex flex-col gap-4 sm:flex-row sm:items-start">
                <div
                  className={cn(
                    'shrink-0 rounded-lg border border-[var(--htk-border-strong)] bg-white p-2',
                    expired && 'opacity-30',
                  )}
                >
                  {link && qrDataUrl && !qrFailed ? (
                    <img
                      src={qrDataUrl}
                      width={164}
                      height={164}
                      alt="Pairing QR code"
                      className="block h-[164px] w-[164px]"
                    />
                  ) : (
                    <div className="flex h-[164px] w-[164px] items-center justify-center text-center text-[12px] text-[#10131A]">
                      QR unavailable
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                    Pairing code
                  </div>
                  <div className="mt-0.5 font-display text-[22px] font-semibold tracking-[3px] text-[var(--htk-text-primary)]">
                    {offer.code.trim() || '—'}
                  </div>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <div>
                      <div className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                        Host
                      </div>
                      <div className="htk-data break-all text-[11px] text-[var(--htk-text-secondary)]">
                        {offerEndpoint}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                        TLS fingerprint
                      </div>
                      <div className="htk-data break-all text-[11px] leading-5 text-[var(--htk-text-secondary)]">
                        {offerFingerprint || 'Not reported'}
                      </div>
                    </div>
                  </div>
                  <div className={cn('mt-2 font-mono text-[11px]', expiryColor)}>{expiry}</div>
                  <div className="mt-3">
                    <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                      Pairing link
                    </div>
                    {link ? (
                      <div className="htk-data max-h-[60px] overflow-auto break-all rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 py-1.5 text-[10px] text-[var(--htk-text-tertiary)]">
                        {link}
                      </div>
                    ) : (
                      <div className="text-[12px] text-[var(--htk-danger)]">
                        Link unavailable: the daemon did not report a complete
                        host, port and fingerprint.
                      </div>
                    )}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void startPairing()}
                      disabled={!editable || pairingBusy}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2 text-[11px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
                    >
                      <RefreshCw size={11} className={pairingBusy ? 'animate-spin' : ''} />
                      {pairingBusy ? 'Refreshing…' : 'Refresh code'}
                    </button>
                    <button
                      type="button"
                      disabled={!link}
                      onClick={() => void copy('link', link ?? '')}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                    >
                      {copied === 'link' ? <Check size={11} /> : <Copy size={11} />}
                      {copied === 'link' ? 'Copied' : 'Copy link'}
                    </button>
                    <button
                      type="button"
                      disabled={!offer.code.trim()}
                      onClick={() => void copy('code', offer.code.trim())}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                    >
                      {copied === 'code' ? <Check size={11} /> : <Copy size={11} />}
                      {copied === 'code' ? 'Copied' : 'Copy code'}
                    </button>
                    <button
                      type="button"
                      disabled={!offerFingerprint}
                      onClick={() => void copy('pair-fp', offerFingerprint)}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                    >
                      {copied === 'pair-fp' ? <Check size={11} /> : <Copy size={11} />}
                      {copied === 'pair-fp' ? 'Copied' : 'Copy fingerprint'}
                    </button>
                    <button
                      type="button"
                      disabled={pairingBusy}
                      onClick={() => {
                        setOffer(null);
                        setPairingError(null);
                        setQrDataUrl(null);
                      }}
                      className="inline-flex h-7 items-center rounded-md px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                    >
                      Cancel
                    </button>
                  </div>
                  {pairingError ? (
                    <div className="mt-2 text-[12px] text-[var(--htk-danger)]">
                      {pairingError}
                    </div>
                  ) : null}
                </div>
              </div>
            )}
          </section>

          <section className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-4">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-[var(--htk-text-primary)]">
                Paired devices
              </span>
              <span className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                {devices.length}
              </span>
              <button
                type="button"
                onClick={() => void refreshDevices()}
                disabled={!editable || devicesLoading}
                className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
              >
                <RefreshCw size={11} className={devicesLoading ? 'animate-spin' : ''} />
                Refresh
              </button>
            </div>
            <div className="mt-2">
              {loading ? (
                <div className="py-3 text-[12px] text-[var(--htk-text-tertiary)]">
                  Loading devices…
                </div>
              ) : loadError ? (
                <div className="py-3 text-[12px] text-[var(--htk-text-tertiary)]">
                  Devices could not be loaded.
                </div>
              ) : devices.length === 0 ? (
                <div className="flex items-center gap-3 py-3">
                  <Smartphone size={22} className="shrink-0 text-[var(--htk-text-tertiary)]" />
                  <div>
                    <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                      No paired devices
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--htk-text-tertiary)]">
                      Pair a phone above to let it stream its capture here.
                    </div>
                  </div>
                </div>
              ) : (
                <div className="divide-y divide-[var(--htk-hairline)]">
                  {devices.map((device) => {
                    const name = deviceName(device);
                    const kind = device.kind.trim()
                      ? device.kind.trim().toUpperCase()
                      : 'DEVICE';
                    const paired =
                      device.createdAtUnixMs <= 0
                        ? 'Paired at an unknown time'
                        : `Paired ${relativeTime(device.createdAtUnixMs, currentNow)}`;
                    const seen =
                      device.lastSeenUnixMs <= 0
                        ? 'never seen'
                        : `last seen ${relativeTime(device.lastSeenUnixMs, currentNow)}`;
                    const confirming = revokingId === device.id;
                    return (
                      <div key={device.id} className="py-2.5">
                        <div className="flex items-start gap-2">
                          <Smartphone
                            size={16}
                            className="mt-0.5 shrink-0 text-[var(--htk-signal)]"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-[12px] font-medium text-[var(--htk-text-primary)]">
                                {name}
                              </span>
                              <span className="rounded-full border border-[var(--htk-hairline)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--htk-text-tertiary)]">
                                {kind}
                              </span>
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                              {paired} · {seen}
                            </div>
                          </div>
                          {!confirming ? (
                            <button
                              type="button"
                              disabled={!editable}
                              onClick={() => {
                                setRevokingId(device.id);
                                setDeviceError(null);
                                setDeviceNotice(null);
                              }}
                              className="inline-flex h-7 shrink-0 items-center rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[11px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
                            >
                              Revoke
                            </button>
                          ) : null}
                        </div>
                        {confirming ? (
                          <div className="mt-2 flex items-center gap-2 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_40%,transparent)] bg-[var(--htk-raised)] p-2">
                            <span className="flex-1 text-[11px] text-[var(--htk-text-secondary)]">
                              Revoke {name}? It must pair again to reconnect.
                            </span>
                            <button
                              type="button"
                              disabled={revokeBusy}
                              onClick={() => setRevokingId(null)}
                              className="inline-flex h-7 items-center rounded-md border border-[var(--htk-border-strong)] px-2 text-[11px] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)] disabled:opacity-40"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={revokeBusy}
                              onClick={() => void revoke(device)}
                              className="inline-flex h-7 items-center rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_50%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_12%,transparent)] px-2 text-[11px] text-[var(--htk-danger)] hover:bg-[color-mix(in_srgb,var(--htk-danger)_20%,transparent)] disabled:opacity-40"
                            >
                              {revokeBusy ? 'Revoking…' : 'Revoke'}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            {deviceError ? (
              <div className="mt-2 text-[12px] text-[var(--htk-danger)]">{deviceError}</div>
            ) : null}
            {deviceNotice ? (
              <div className="mt-2 text-[12px] text-[var(--htk-text-secondary)]">
                {deviceNotice}
              </div>
            ) : null}
          </section>
        </div>
      </div>
    </div>
  );
}
