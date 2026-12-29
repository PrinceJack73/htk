import { useCallback, useEffect, useRef, useState } from 'react';
import { Smartphone } from 'lucide-react';
import type {
  AndroidActionResult,
  AndroidDevice,
  AndroidDeviceList,
  DaemonStatus,
} from '@shared/contract';
import { describeError } from '@/lib/stores';
import { cn } from '@/lib/utils';

const REFRESH_MS = 5000;
const STUDIO_URL = 'https://developer.android.com/studio';

const primaryButton =
  'inline-flex h-7 shrink-0 items-center rounded-md bg-[var(--htk-signal)] px-2.5 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95 disabled:opacity-40';
const secondaryButton =
  'inline-flex h-7 shrink-0 items-center rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40';

/** One-click capture of Android emulators and rooted devices over adb. */
export function AndroidSection({
  connected,
  status,
}: {
  connected: boolean;
  status: DaemonStatus | null;
}) {
  const [list, setList] = useState<AndroidDeviceList | null>(null);
  const [busy, setBusy] = useState<{ id: string; label: string } | null>(null);
  const [notice, setNotice] = useState<AndroidActionResult | null>(null);
  const loading = useRef(false);

  const load = useCallback(async () => {
    if (loading.current || !window.htk?.android) return;
    loading.current = true;
    try {
      setList(await window.htk.android.list());
    } catch (error) {
      setList({ adbFound: true, emulatorFound: true, devices: [], emulators: [], error: describeError(error) });
    } finally {
      loading.current = false;
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const act = async (id: string, label: string, action: () => Promise<AndroidActionResult>) => {
    if (busy) return;
    setNotice(null);
    setBusy({ id, label });
    try {
      setNotice(await action());
      await load();
    } catch (error) {
      setNotice({ ok: false, message: describeError(error) });
    } finally {
      setBusy(null);
    }
  };

  const capture = (device: AndroidDevice) => {
    if (!status) return;
    void act(device.serial, 'Starting…', () =>
      window.htk.android.start(device.serial, status.proxyPort, status.caPath),
    );
  };
  // Stopping must work without HTK's service: that is when a device is offline.
  const stop = (device: AndroidDevice) =>
    void act(device.serial, 'Stopping…', () =>
      window.htk.android.stop(device.serial, status?.caPath ?? ''),
    );

  const needsSetup =
    list !== null &&
    !list.error &&
    list.devices.length === 0 &&
    list.emulators.every((emulator) => emulator.playStore);
  const message = !list
    ? 'Looking for devices…'
    : list.error
      ? `Could not list devices: ${list.error}`
      : '';

  return (
    <section
      aria-label="Capture an Android emulator"
      className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-4"
    >
      <div className="text-[13px] font-medium text-[var(--htk-text-primary)]">
        Capture an Android emulator
      </div>
      <div className="mt-0.5 text-[12px] leading-5 text-[var(--htk-text-tertiary)]">
        Reads HTTPS from most apps on an emulator or rooted phone. Some apps
        with extra checks, such as banking apps, still refuse. Capture is undone
        when you stop it or quit HTK.
      </div>
      {message ? (
        <div className="mt-3 text-[12px] leading-5 text-[var(--htk-text-secondary)]">{message}</div>
      ) : null}
      {needsSetup ? <SetupGuide studioInstalled={list.emulatorFound} /> : null}
      {list && list.devices.length + list.emulators.length > 0 ? (
        <div className="mt-2 divide-y divide-[var(--htk-hairline)]">
          {list.devices.map((device) => {
            const working = busy?.id === device.serial;
            return (
              <div key={device.serial} className="flex items-center gap-2 py-2.5">
                <Smartphone
                  size={16}
                  className={cn(
                    'shrink-0',
                    device.state === 'capturing'
                      ? 'text-[var(--htk-signal)]'
                      : 'text-[var(--htk-text-tertiary)]',
                  )}
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-medium text-[var(--htk-text-primary)]">
                    {device.name}
                  </div>
                  <div className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {[
                      device.release && `Android ${device.release}`,
                      device.emulator ? 'Emulator' : 'Phone',
                      device.state === 'capturing' && 'Capturing',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                  {device.detail ? (
                    <div
                      className={cn(
                        'mt-0.5 text-[11px] leading-4',
                        device.state === 'interrupted'
                          ? 'text-[var(--htk-warn)]'
                          : 'text-[var(--htk-text-secondary)]',
                      )}
                    >
                      {device.detail}
                    </div>
                  ) : null}
                </div>
                {working ? (
                  <button type="button" disabled className={secondaryButton}>
                    {busy.label}
                  </button>
                ) : (
                  <>
                    {device.state === 'ready' || device.state === 'interrupted' ? (
                      <button
                        type="button"
                        disabled={busy !== null || !status || !connected}
                        onClick={() => capture(device)}
                        className={primaryButton}
                      >
                        Capture
                      </button>
                    ) : null}
                    {device.state === 'capturing' || device.state === 'interrupted' ? (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => stop(device)}
                        className={secondaryButton}
                      >
                        Stop
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            );
          })}
          {list.emulators.map((emulator) => (
            <div key={`avd:${emulator.id}`} className="flex items-center gap-2 py-2.5">
              <Smartphone size={16} className="shrink-0 text-[var(--htk-text-tertiary)]" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12px] font-medium text-[var(--htk-text-primary)]">
                  {emulator.name}
                </div>
                <div className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {[emulator.release && `Android ${emulator.release}`, 'Emulator', 'Not running']
                    .filter(Boolean)
                    .join(' · ')}
                </div>
                {emulator.playStore ? (
                  <div className="mt-0.5 text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                    Includes the Play Store, which blocks capture. Create one with a
                    &quot;Google APIs&quot; image instead.
                  </div>
                ) : null}
              </div>
              {emulator.playStore ? null : (
                <button
                  type="button"
                  disabled={busy !== null || emulator.starting}
                  onClick={() =>
                    void act(`avd:${emulator.id}`, 'Starting…', () =>
                      window.htk.android.startEmulator(emulator.id),
                    )
                  }
                  className={secondaryButton}
                >
                  {emulator.starting || busy?.id === `avd:${emulator.id}` ? 'Starting…' : 'Start'}
                </button>
              )}
            </div>
          ))}
        </div>
      ) : null}
      {notice ? (
        <div
          role="status"
          className={cn(
            'mt-2 text-[12px] leading-5',
            notice.ok ? 'text-[var(--htk-text-secondary)]' : 'text-[var(--htk-danger)]',
          )}
        >
          {notice.message}
        </div>
      ) : null}
    </section>
  );
}

function SetupGuide({ studioInstalled }: { studioInstalled: boolean }) {
  const steps = [
    studioInstalled ? 'Open Android Studio.' : 'Install Android Studio. It is free and includes the emulator.',
    'Open Device Manager and create a virtual device.',
    'Choose an Android 14 image marked "Google APIs", not "Google Play".',
    'Come back here and click Start, then Capture.',
  ];
  return (
    <div className="mt-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
      <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
        Set up an emulator
      </div>
      <ol className="mt-1 list-decimal space-y-0.5 pl-4 text-[12px] leading-5 text-[var(--htk-text-secondary)]">
        {steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {studioInstalled ? null : (
        <button
          type="button"
          onClick={() => void window.htk.app.openExternal(STUDIO_URL).catch(() => undefined)}
          className={cn(primaryButton, 'mt-2')}
        >
          Get Android Studio
        </button>
      )}
      <div className="mt-2 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
        Have a rooted phone? Connect it by USB with USB debugging on. For other
        phones, use the HTK companion below.
      </div>
    </div>
  );
}
