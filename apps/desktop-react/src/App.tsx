import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import {
  CirclePause,
  FileJson,
  Globe,
  Keyboard,
  ListFilter,
  Pause,
  Play,
  Plus,
  Send,
  Settings,
  ShieldCheck,
  Smartphone,
  Square,
  X,
} from 'lucide-react';
import type { AppInfo, ExchangeRow } from '@shared/contract';
import {
  CommandPalette,
  type CommandItem,
} from '@/components/motion/command-palette';
import { ThemeToggle } from '@/components/motion/theme-toggle';
import { Tooltip, TooltipProvider } from '@/components/motion/tooltip';
import { ErrorBoundary } from '@/components/htk/ErrorBoundary';
import { Hairline } from '@/components/htk/Hairline';
import { RailButton } from '@/components/htk/RailButton';
import { StatusDot } from '@/components/htk/StatusDot';
import { ApiPage } from '@/screens/ApiPage';
import { HarImportPage } from '@/components/dialogs';
import { MocksOverlay } from '@/components/rules/MocksPanel';
import {
  applyMocksToRules,
  loadMocksStore,
  makeMockId,
  mockFromCapture,
  saveMocksStore,
} from '@/lib/mocks-model';
import {
  clonePauseConditions,
  autoResumeNonMatchingPauses,
  isPauseConditionsEmpty,
  loadPauseConditionStore,
  pauseConditionKey,
} from '@/lib/pause-conditions';
import { createEmptyRule, encodeRules, parseRulesForLoad } from '@/lib/rules-model';
import { bytesToText, decodeBase64 } from '@/lib/format';
import { CapturePage } from '@/screens/CapturePage';
import { PausedPage } from '@/screens/PausedPage';
import { RulesPage } from '@/screens/RulesPage';
import {
  DevicesPage,
  SettingsPage,
  SystemPage,
} from '@/screens/SettingsPage';
import {
  AppearanceStore,
  bridgeStorage,
  saveDesktopSettings,
} from '@/lib/stores';
import { applyAccentColor, storeAccentColor } from '@/lib/accent';
import { useApiWorkspace } from '@/lib/use-api';
import { useCaptureWorkspace } from '@/lib/use-capture';
import { useDaemon } from '@/lib/use-daemon';
import { cn } from '@/lib/utils';

type Section =
  | 'capture'
  | 'api'
  | 'rules'
  | 'paused'
  | 'system'
  | 'devices'
  | 'settings'
  | 'harImport';

const SECTION_SHORTCUTS: Record<Section, string> = {
  capture: '⌘1',
  rules: '⌘2',
  paused: '⌘3',
  system: '⌘4',
  devices: '⌘5',
  settings: '⌘6',
  harImport: '⌘7',
  api: '⌘8',
};

function HtkMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M12 1.8 21 6.9v10.2L12 22.2 3 17.1V6.9L12 1.8Z"
        fill="none"
        stroke="var(--htk-signal)"
        strokeWidth="1.6"
      />
      <path
        d="M12 7.2 16.4 12 12 16.8 7.6 12 12 7.2Z"
        fill="var(--htk-signal)"
      />
    </svg>
  );
}

function IconButton({
  label,
  onClick,
  disabled = false,
  children,
  danger = false,
}: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  children: React.ReactNode;
  danger?: boolean;
}) {
  return (
    <Tooltip content={label} delay={350}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          'flex h-7 w-7 items-center justify-center rounded-md border border-transparent text-[var(--htk-text-secondary)] outline-none transition-colors hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-35',
          danger && 'hover:border-[color-mix(in_srgb,var(--htk-danger)_40%,transparent)] hover:text-[var(--htk-danger)]',
        )}
      >
        {children}
      </button>
    </Tooltip>
  );
}

function ShortcutSheet({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = [
    ['⌘K / Ctrl+K', 'Open command palette'],
    ['⌘1', 'Capture'],
    ['⌘2', 'Rules'],
    ['⌘3', 'Paused requests'],
    ['⌘4', 'System setup'],
    ['⌘5', 'Devices'],
    ['⌘6', 'Settings'],
    ['⌘8', 'API client'],
    ['⌘F / Ctrl+F', 'Focus capture search'],
    ['Enter', 'Send request from URL field'],
    ['?', 'Toggle this shortcut sheet'],
    ['Esc', 'Close overlays'],
  ];
  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[460px] rounded-lg border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-4 shadow-2xl">
        <div className="mb-3 flex items-center gap-2">
          <Keyboard size={15} className="text-[var(--htk-signal)]" />
          <span className="font-display text-[15px] font-semibold text-[var(--htk-text-primary)]">
            Keyboard shortcuts
          </span>
          <button
            type="button"
            aria-label="Close shortcuts"
            onClick={onClose}
            className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
          >
            <X size={14} />
          </button>
        </div>
        <div className="divide-y divide-[var(--htk-hairline)]">
          {rows.map(([keys, label]) => (
            <div
              key={keys}
              className="flex items-center justify-between gap-3 py-1.5"
            >
              <span className="text-[12px] text-[var(--htk-text-secondary)]">
                {label}
              </span>
              <kbd className="rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-text-primary)]">
                {keys}
              </kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const daemonHook = useDaemon();
  const daemon = daemonHook.state;
  const connected = daemon?.phase === 'connected';
  const capture = useCaptureWorkspace(daemon);
  const api = useApiWorkspace(connected);
  const { theme, setTheme } = useTheme();
  const setThemeRef = useRef(setTheme);
  setThemeRef.current = setTheme;
  const appearanceStore = useMemo(() => new AppearanceStore(bridgeStorage()), []);
  const skipThemePersistRef = useRef(true);
  const [section, setSection] = useState<Section>('capture');
  const [pausedCount, setPausedCount] = useState(0);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [systemProxyOn, setSystemProxyOn] = useState(false);
  const [harSource, setHarSource] = useState('');
  const [harAutoImport, setHarAutoImport] = useState(false);
  const [sessionsSignal, setSessionsSignal] = useState(0);
  const [mocksOpen, setMocksOpen] = useState(false);
  const [selectedCaptureRow, setSelectedCaptureRow] = useState<ExchangeRow | null>(null);
  const [focusCaptureExchangeId, setFocusCaptureExchangeId] = useState<string | null>(null);
  const [shellNotice, setShellNotice] = useState<string | null>(null);
  const shellNoticeTimer = useRef<number | null>(null);
  const sectionRef = useRef<Section>(section);
  const previousPausedCountRef = useRef(0);
  const resolvedPauseIdsRef = useRef<Set<string>>(new Set());
  sectionRef.current = section;

  const showShellNotice = useCallback((message: string) => {
    setShellNotice(message);
    if (shellNoticeTimer.current !== null) {
      window.clearTimeout(shellNoticeTimer.current);
    }
    shellNoticeTimer.current = window.setTimeout(() => {
      shellNoticeTimer.current = null;
      setShellNotice(null);
    }, 3200);
  }, []);

  useEffect(() => {
    void window.htk.app.info().then(setAppInfo).catch(() => undefined);
    let cancelled = false;
    void (async () => {
      let initialTheme: 'system' | 'dark' | 'light' = 'system';
      try {
        const stored = await appearanceStore.loadOrNull();
        if (stored) initialTheme = stored;
      } catch {
        // Fall back to desktop settings below.
      }
      try {
        const storedAccent = await appearanceStore.loadAccent();
        if (storedAccent) {
          applyAccentColor(storedAccent);
          storeAccentColor(storedAccent);
        }
      } catch {
        // Keep the locally remembered accent color.
      }
      try {
        const settings = await window.htk.desktop?.getSettings?.();
        if (
          initialTheme === 'system' &&
          settings &&
          settings.theme !== 'system'
        ) {
          initialTheme = settings.theme;
        }
      } catch {
        // Desktop settings fall back to the stored appearance preference.
      }
      if (cancelled) return;
      skipThemePersistRef.current = false;
      setThemeRef.current(initialTheme);
    })();
    return () => {
      cancelled = true;
    };
  }, [appearanceStore]);

  useEffect(() => {
    if (skipThemePersistRef.current) return;
    if (theme !== 'system' && theme !== 'dark' && theme !== 'light') return;
    void appearanceStore.save(theme).catch(() => undefined);
    if (window.htk?.desktop) {
      void saveDesktopSettings({ theme }).catch(() => undefined);
    }
  }, [appearanceStore, theme]);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const status = await window.htk.system.status(daemon?.status?.caPath);
        if (!cancelled) setSystemProxyOn(status.proxyEnabled);
      } catch {
        // system proxy integration is platform specific
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 8000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [daemon?.status?.caPath]);

  useEffect(() => {
    const off = window.htk.desktop.onAction((action) => {
      if (action === 'pause' || action === 'resume') {
        void capture.togglePause();
      } else if (action === 'toggleProxy') {
        void (async () => {
          try {
            const status = await window.htk.system.status(daemon?.status?.caPath);
            const host = daemon?.status?.proxyHost || '127.0.0.1';
            const port = daemon?.status?.proxyPort || 8081;
            await window.htk.system.setProxy(!status.proxyEnabled, host, port);
          } catch {
            // reported on the System page
          }
        })();
      }
    });
    return off;
  }, [capture, daemon?.status?.caPath, daemon?.status?.proxyHost, daemon?.status?.proxyPort]);

  useEffect(() => {
    const live = Boolean(
      capture.activeSession &&
        capture.activeSession.endedAtUnixMs === 0 &&
        capture.activeSession.state !== 'paused',
    );
    void window.htk.desktop
      .updateTray({
        recording: live,
        pausedCount,
        systemProxy: systemProxyOn,
      })
      .catch(() => undefined);
  }, [capture.activeSession, pausedCount, systemProxyOn]);

  useEffect(() => {
    if (!connected) {
      setPausedCount(0);
      previousPausedCountRef.current = 0;
      return;
    }
    let cancelled = false;
    const tick = async () => {
      try {
        let items = await window.htk.paused.list();
        // Desktop pause conditions auto-resume anywhere in the shell; the
        // Paused page also runs this while it is open.
        if (items.length > 0 && sectionRef.current !== 'paused') {
          try {
            let rules: ReturnType<typeof parseRulesForLoad>['rules'] = [];
            try {
              const json = await window.htk.rules.get();
              const loaded = parseRulesForLoad(json);
              rules = loaded.error === null ? loaded.rules : [];
            } catch {
              rules = [];
            }
            const stored = await loadPauseConditionStore();
            const byName: Record<string, ReturnType<typeof createEmptyRule>> = {};
            for (const rule of rules) {
              const storedConditions = stored[pauseConditionKey(rule.name)];
              const effective =
                storedConditions && !isPauseConditionsEmpty(storedConditions)
                  ? clonePauseConditions(storedConditions)
                  : rule.pauseConditions && !isPauseConditionsEmpty(rule.pauseConditions)
                    ? clonePauseConditions(rule.pauseConditions)
                    : null;
              byName[rule.name] = { ...rule, pauseConditions: effective };
            }
            if (rules.length === 0) {
              for (const [name, conditions] of Object.entries(stored)) {
                if (isPauseConditionsEmpty(conditions)) continue;
                byName[name] = {
                  ...createEmptyRule(name),
                  pauseConditions: clonePauseConditions(conditions),
                };
              }
            }
            const outcome = await autoResumeNonMatchingPauses(
              items,
              byName,
              resolvedPauseIdsRef.current,
              (id) => window.htk.paused.resolve({ id, continueRequest: true }),
            );
            if (outcome.resolvedIds.length > 0) {
              items = await window.htk.paused.list();
              if (!cancelled) {
                showShellNotice(
                  `Auto-resumed ${outcome.resolvedIds.length} pause${
                    outcome.resolvedIds.length === 1 ? '' : 's'
                  } · conditions not met`,
                );
              }
            }
          } catch {
            // Auto-resume is best effort; the Paused page shows explicit errors.
          }
        }
        if (cancelled) return;
        setPausedCount(items.length);
        if (
          items.length > previousPausedCountRef.current &&
          sectionRef.current === 'capture'
        ) {
          setSection('paused');
        }
        previousPausedCountRef.current = items.length;
      } catch {
        // Surfaces in the Paused page; keep the rail badge quiet here.
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 1600);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connected, showShellNotice]);

  useEffect(() => {
    const shortcutSections: Record<string, Section> = {
      '1': 'capture',
      '2': 'rules',
      '3': 'paused',
      '4': 'system',
      '5': 'devices',
      '6': 'settings',
      '7': 'harImport',
      '8': 'api',
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (event.key === 'Escape') {
        setShowShortcuts(false);
        return;
      }
      if (typing) return;
      if (event.key === '?') {
        event.preventDefault();
        setShowShortcuts((open) => !open);
        return;
      }
      if (!(event.metaKey || event.ctrlKey)) return;
      const destination = shortcutSections[event.key];
      if (destination) {
        event.preventDefault();
        setSection(destination);
        return;
      }
      if (event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setSection('capture');
        window.setTimeout(() => {
          const input = document.getElementById('capture-search');
          if (input instanceof HTMLInputElement) {
            input.focus();
            input.select();
          }
        }, 0);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const commandItems = useMemo<CommandItem[]>(
    () => [
      {
        id: 'go-capture',
        label: 'Go to Capture',
        group: 'Navigate',
        hint: '⌘1',
        icon: Globe,
        onSelect: () => setSection('capture'),
      },
      {
        id: 'go-api',
        label: 'Go to API client',
        group: 'Navigate',
        hint: '⌘8',
        icon: Send,
        onSelect: () => setSection('api'),
      },
      {
        id: 'go-rules',
        label: 'Go to Rules',
        group: 'Navigate',
        hint: '⌘2',
        icon: ListFilter,
        onSelect: () => setSection('rules'),
      },
      {
        id: 'go-paused',
        label: 'Go to Paused requests',
        group: 'Navigate',
        hint: '⌘3',
        icon: CirclePause,
        onSelect: () => setSection('paused'),
      },
      {
        id: 'go-system',
        label: 'Go to System setup',
        group: 'Navigate',
        hint: '⌘4',
        icon: ShieldCheck,
        onSelect: () => setSection('system'),
      },
      {
        id: 'go-devices',
        label: 'Go to Devices',
        group: 'Navigate',
        hint: '⌘5',
        icon: Smartphone,
        onSelect: () => setSection('devices'),
      },
      {
        id: 'go-har-import',
        label: 'Import HAR',
        group: 'Sessions',
        hint: '⌘7',
        icon: FileJson,
        onSelect: () => {
          setHarSource('');
          setHarAutoImport(false);
          setSection('harImport');
        },
      },
      {
        id: 'import-har-clipboard',
        label: 'Import HAR from clipboard',
        group: 'Sessions',
        keywords: ['paste', 'session'],
        onSelect: () => {
          void (async () => {
            try {
              const text = await navigator.clipboard.readText();
              setHarSource(text);
              setHarAutoImport(true);
            } catch {
              setHarSource('');
              setHarAutoImport(false);
            }
            setSection('harImport');
          })();
        },
      },
      {
        id: 'go-settings',
        label: 'Go to Settings',
        group: 'Navigate',
        hint: '⌘6',
        icon: Settings,
        onSelect: () => setSection('settings'),
      },
      {
        id: 'api-new-request',
        label: 'New API request',
        group: 'API',
        keywords: ['http', 'collection'],
        icon: Plus,
        onSelect: () => {
          setSection('api');
          api.newRequest();
        },
      },
      {
        id: 'api-new-graphql-request',
        label: 'New GraphQL request',
        group: 'API',
        keywords: ['graphql', 'query'],
        icon: Plus,
        onSelect: () => {
          setSection('api');
          api.newRequest(true);
        },
      },
      {
        id: 'api-new-websocket-request',
        label: 'New WebSocket request',
        group: 'API',
        keywords: ['websocket', 'ws', 'wss', 'socket'],
        icon: Plus,
        onSelect: () => {
          setSection('api');
          api.newWebSocketRequest();
        },
      },
      {
        id: 'api-new-socketio-request',
        label: 'New Socket.IO request',
        group: 'API',
        keywords: ['socket.io', 'socketio', 'engine.io', 'sio', 'realtime'],
        icon: Plus,
        onSelect: () => {
          setSection('api');
          api.newSocketIoRequest();
        },
      },
      {
        id: 'api-new-mqtt-request',
        label: 'New MQTT request',
        group: 'API',
        keywords: ['mqtt', 'broker', 'publish', 'subscribe', 'iot'],
        icon: Plus,
        onSelect: () => {
          setSection('api');
          api.newMqttRequest();
        },
      },
      {
        id: 'api-save',
        label: 'Save API collection',
        group: 'API',
        keywords: ['persist'],
        onSelect: () => {
          setSection('api');
          void api.saveSelectedCollection();
        },
      },
      {
        id: 'api-send',
        label: 'Send API request',
        group: 'API',
        keywords: ['run', 'execute'],
        icon: Send,
        onSelect: () => {
          setSection('api');
          void api.send();
        },
      },
      {
        id: 'capture-focus-search',
        label: 'Focus capture search',
        group: 'Capture',
        hint: '⌘F',
        onSelect: () => {
          setSection('capture');
          window.setTimeout(() => {
            window.dispatchEvent(new Event('htk-capture-focus-search'));
          }, 30);
        },
      },
      {
        id: 'capture-clear-search',
        label: 'Clear capture search and filters',
        group: 'Capture',
        onSelect: () => {
          setSection('capture');
          window.setTimeout(() => {
            window.dispatchEvent(new Event('htk-capture-clear-search'));
          }, 30);
        },
      },
      {
        id: 'open-sessions',
        label: 'Open sessions',
        group: 'Sessions',
        onSelect: () => {
          setSection('capture');
          setSessionsSignal((value) => value + 1);
          window.setTimeout(() => {
            window.dispatchEvent(new Event('htk-capture-open-sessions'));
          }, 30);
        },
      },
      {
        id: 'open-mocks',
        label: 'Open mocks',
        group: 'Capture',
        keywords: ['mock', 'response', 'rules'],
        onSelect: () => setMocksOpen(true),
      },
      {
        id: 'mock-selected',
        label: 'Mock selected response',
        group: 'Capture',
        keywords: ['mock', 'capture'],
        onSelect: () => {
          void (async () => {
            const row = selectedCaptureRow;
            if (!row) {
              showShellNotice('Select a captured exchange first.');
              return;
            }
            try {
              let body = '';
              if (row.responseBody?.blobId) {
                const blob = await window.htk.capture.blob(row.responseBody.blobId);
                body = bytesToText(decodeBase64(blob.base64));
              }
              const parsed = new URL(row.url);
              const headers: Record<string, string> = {};
              for (const header of row.responseHeaders) headers[header.name] = header.value;
              const entry = mockFromCapture({
                id: makeMockId(),
                method: row.method,
                host: parsed.host,
                path: `${parsed.pathname}${parsed.search}`,
                status: row.status,
                responseHeaders: headers,
                body,
              });
              const mocks = [...(await loadMocksStore()), entry];
              await saveMocksStore(mocks);
              const rulesJson = await window.htk.rules.get();
              const loaded = parseRulesForLoad(rulesJson);
              if (loaded.error !== null) throw new Error(loaded.error);
              const merged = applyMocksToRules(loaded.rules, mocks);
              await window.htk.rules.set(encodeRules(merged));
              showShellNotice(`Mock created for ${row.method} ${parsed.host}${parsed.pathname}`);
            } catch (err) {
              showShellNotice(err instanceof Error ? err.message : String(err));
            }
          })();
        },
      },
      {
        id: 'new-api-folder',
        label: 'New API folder',
        group: 'API',
        onSelect: () => {
          setSection('api');
          api.newFolder();
        },
      },
      {
        id: 'system-toggle-proxy',
        label: systemProxyOn ? 'Turn off system proxy' : 'Turn on system proxy',
        group: 'System',
        keywords: ['proxy', 'network'],
        onSelect: () => {
          void (async () => {
            try {
              const status = await window.htk.system.status(daemon?.status?.caPath);
              const enabled = !status.proxyEnabled;
              const result = await window.htk.system.setProxy(
                enabled,
                daemon?.status?.proxyHost || '127.0.0.1',
                daemon?.status?.proxyPort || 8081,
              );
              setSystemProxyOn(result.status?.proxyEnabled ?? enabled);
              showShellNotice(result.message);
            } catch (err) {
              showShellNotice(err instanceof Error ? err.message : String(err));
            }
          })();
        },
      },
      {
        id: 'system-toggle-ca',
        label: 'Trust / untrust capture CA',
        group: 'System',
        keywords: ['certificate', 'ca', 'tls'],
        onSelect: () => {
          void (async () => {
            try {
              const status = await window.htk.system.status(daemon?.status?.caPath);
              const result = await window.htk.system.setCaTrust(
                !status.caTrusted,
                status.caPath || daemon?.status?.caPath || '',
              );
              showShellNotice(result.message);
            } catch (err) {
              showShellNotice(err instanceof Error ? err.message : String(err));
            }
          })();
        },
      },
      {
        id: 'retry-connection',
        label: 'Retry daemon connection',
        group: 'Daemon',
        onSelect: () => void daemonHook.retry(),
      },
      {
        id: 'pair-phone',
        label: 'Pair a phone',
        group: 'Devices',
        onSelect: () => setSection('devices'),
      },
      {
        id: 'session-new',
        label: 'New capture session',
        group: 'Session',
        onSelect: () => void capture.newSession(),
      },
      {
        id: 'session-stop',
        label: 'Stop capture session',
        group: 'Session',
        onSelect: () => void capture.stopSession(),
      },
      {
        id: 'session-pause',
        label:
          capture.activeSession?.state === 'paused'
            ? 'Resume capture'
            : 'Pause capture',
        group: 'Session',
        icon: capture.activeSession?.state === 'paused' ? Play : Pause,
        onSelect: () => void capture.togglePause(),
      },
      {
        id: 'daemon-restart',
        label: 'Restart daemon',
        group: 'Daemon',
        onSelect: () => void daemonHook.restart(),
      },
      {
        id: 'theme-dark',
        label: 'Appearance: Dark',
        group: 'Appearance',
        onSelect: () => setTheme('dark'),
      },
      {
        id: 'theme-light',
        label: 'Appearance: Light',
        group: 'Appearance',
        onSelect: () => setTheme('light'),
      },
      {
        id: 'theme-system',
        label: 'Appearance: System',
        group: 'Appearance',
        onSelect: () => setTheme('system'),
      },
      {
        id: 'shortcuts',
        label: 'Keyboard shortcuts',
        group: 'Help',
        hint: '?',
        icon: Keyboard,
        onSelect: () => setShowShortcuts(true),
      },
    ],
    [
      api,
      capture,
      daemonHook,
      selectedCaptureRow,
      setTheme,
      showShellNotice,
      systemProxyOn,
    ],
  );

  const activeSession = capture.activeSession;
  const sessionLive = activeSession && activeSession.endedAtUnixMs === 0;
  const sessionPaused = activeSession?.state === 'paused';
  const connectionLabel = !daemon
    ? 'CONNECTING'
    : daemon.phase === 'connected'
      ? sessionLive
        ? sessionPaused
          ? 'PAUSED'
          : 'LIVE'
        : 'IDLE'
      : daemon.phase.toUpperCase();
  const connectionColor = !daemon
    ? 'var(--htk-text-tertiary)'
    : daemon.phase === 'connected'
      ? sessionLive
        ? sessionPaused
          ? 'var(--htk-warn)'
          : 'var(--htk-signal)'
        : 'var(--htk-info)'
      : 'var(--htk-danger)';

  const page = (() => {
    switch (section) {
      case 'capture':
        return (
          <CapturePage
            workspace={capture}
            daemon={daemon}
            openSessionsSignal={sessionsSignal}
            onSelectionChange={setSelectedCaptureRow}
            focusExchangeId={focusCaptureExchangeId}
            onFocusExchangeConsumed={() => setFocusCaptureExchangeId(null)}
            onSendToApi={(draft) => {
              api.addCapturedRequest(draft);
              setSection('api');
              api.setNotice('Captured request added to the API client');
            }}
          />
        );
      case 'api':
        return (
          <ApiPage
            workspace={api}
            daemon={daemon}
            onOpenExchange={(exchangeId) => {
              const recordingId = capture.recordingSessionId;
              if (
                recordingId &&
                capture.activeSession?.id !== recordingId
              ) {
                const session = capture.sessions.find(
                  (item) => item.id === recordingId,
                );
                if (session) void capture.selectSession(session);
              }
              setFocusCaptureExchangeId(exchangeId);
              setSection('capture');
            }}
          />
        );
      case 'rules':
        return <RulesPage daemon={daemon} />;
      case 'paused':
        return <PausedPage daemon={daemon} onCountChange={setPausedCount} />;
      case 'system':
        return (
          <SystemPage
            daemon={daemon}
            workspace={capture}
            onRestartDaemon={() => void daemonHook.restart()}
          />
        );
      case 'devices':
        return <DevicesPage connected={connected} daemon={daemon} />;
      case 'settings':
        return (
          <SettingsPage
            daemon={daemon}
            onRestartDaemon={() => void daemonHook.restart()}
          />
        );
      case 'harImport':
        return (
          <HarImportPage
            initialSource={harSource}
            autoImport={harAutoImport}
            onClose={() => setSection('capture')}
            onSwitchSession={async (session) => {
              await capture.selectSession(session);
              setSection('capture');
            }}
          />
        );
    }
  })();

  return (
    <TooltipProvider delay={350} closeDelay={80} skipDelay={250}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--htk-canvas)] text-[var(--htk-text-primary)]">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2.5">
          <div className="flex items-center gap-2 pr-1">
            <HtkMark />
            <span className="font-display text-[14px] font-semibold tracking-[0.2px] text-[var(--htk-text-primary)]">
              HTK
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <StatusDot
              color={connectionColor}
              pulse={connectionLabel === 'LIVE'}
            />
            <span
              className="font-mono text-[10px] font-medium tracking-[0.4px]"
              style={{ color: connectionColor }}
            >
              {connectionLabel}
            </span>
          </div>
          <span className="mx-1 h-4 w-px bg-[var(--htk-hairline)]" />
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 max-w-[190px] truncate font-mono text-[11px] text-[var(--htk-text-secondary)]">
              {activeSession
                ? activeSession.name
                : connected
                  ? 'no session'
                  : 'daemon starting…'}
            </span>
            {activeSession ? (
              <span className="rounded border border-[var(--htk-hairline)] px-1 font-mono text-[9px] uppercase text-[var(--htk-text-tertiary)]">
                {sessionLive ? activeSession.state : 'closed'}
              </span>
            ) : null}
          </div>
          <IconButton
            label="Stop session"
            danger
            disabled={!connected || !sessionLive || capture.sessionBusy}
            onClick={() => void capture.stopSession()}
          >
            <Square size={12} />
          </IconButton>
          <IconButton
            label="New session"
            disabled={!connected || capture.sessionBusy}
            onClick={() => void capture.newSession()}
          >
            <Plus size={14} />
          </IconButton>

          <div className="ml-auto flex items-center gap-1.5">
            {daemon?.error ? (
              <span
                className="max-w-[320px] truncate font-mono text-[10px] text-[var(--htk-danger)]"
                title={daemon.error}
              >
                {daemon.error}
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => setSection('system')}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            >
              <ShieldCheck size={12} />
              System
            </button>
            <button
              type="button"
              onClick={() => void capture.togglePause()}
              disabled={!connected || !sessionLive || capture.sessionBusy}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
            >
              {sessionPaused ? <Play size={12} /> : <Pause size={12} />}
              {sessionPaused ? 'Resume' : 'Pause'}
            </button>
            <span className="ml-1 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              {capture.rows.length} requests
            </span>
            <Tooltip content="Command palette (⌘K)" delay={350}>
              <button
                type="button"
                aria-label="Open command palette"
                onClick={() =>
                  window.dispatchEvent(
                    new KeyboardEvent('keydown', {
                      key: 'k',
                      metaKey: true,
                      bubbles: true,
                    }),
                  )
                }
                className="flex h-7 items-center gap-1 rounded-md border border-[var(--htk-hairline)] px-2 font-mono text-[10px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
              >
                ⌘K
              </button>
            </Tooltip>
          </div>
        </header>
        <Hairline />
        <div className="flex min-h-0 flex-1">
          <nav className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-[var(--htk-hairline)] bg-[var(--htk-surface)] py-1.5">
            <RailButton
              icon={<Globe size={16} />}
              label="Capture"
              shortcut={SECTION_SHORTCUTS.capture}
              active={section === 'capture'}
              onClick={() => setSection('capture')}
            />
            <RailButton
              icon={<Send size={16} />}
              label="API client"
              shortcut={SECTION_SHORTCUTS.api}
              active={section === 'api'}
              onClick={() => setSection('api')}
            />
            <RailButton
              icon={<ListFilter size={16} />}
              label="Rules"
              shortcut={SECTION_SHORTCUTS.rules}
              active={section === 'rules'}
              onClick={() => setSection('rules')}
            />
            <RailButton
              icon={<CirclePause size={16} />}
              label="Paused"
              shortcut={SECTION_SHORTCUTS.paused}
              active={section === 'paused'}
              badge={pausedCount}
              onClick={() => setSection('paused')}
            />
            <RailButton
              icon={<ShieldCheck size={16} />}
              label="System setup"
              shortcut={SECTION_SHORTCUTS.system}
              active={section === 'system'}
              onClick={() => setSection('system')}
            />
            <div className="flex-1" />
            <Tooltip content="Toggle appearance" side="right" sideOffset={8} delay={350}>
              <span className="inline-flex">
                <ThemeToggle
                  variant="circle"
                  start="bottom-up"
                  className="flex h-9 w-9 items-center justify-center rounded-md text-[var(--htk-text-secondary)] outline-none transition-colors hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                  iconClassName="h-4 w-4"
                />
              </span>
            </Tooltip>
            <RailButton
              icon={<Smartphone size={16} />}
              label="Devices"
              shortcut={SECTION_SHORTCUTS.devices}
              active={section === 'devices'}
              onClick={() => setSection('devices')}
            />
            <RailButton
              icon={<Settings size={16} />}
              label="Settings"
              shortcut={SECTION_SHORTCUTS.settings}
              active={section === 'settings'}
              onClick={() => setSection('settings')}
            />
          </nav>
          <Hairline vertical />
          <main className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <ErrorBoundary label={section === 'api' ? 'API client' : section === 'capture' ? 'Capture' : section}>
              {page}
            </ErrorBoundary>
          </main>
        </div>
        <Hairline />
        <footer className="flex h-6 shrink-0 items-center gap-3 bg-[var(--htk-surface)] px-2.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          <span className="flex items-center gap-1.5">
            <StatusDot
              color={connected ? 'var(--htk-signal)' : 'var(--htk-danger)'}
              size={5}
            />
            daemon {daemon ? `${daemon.host}:${daemon.port}` : '—'}
          </span>
          <span className="flex items-center gap-1.5">
            <StatusDot
              color={
                sessionLive
                  ? sessionPaused
                    ? 'var(--htk-warn)'
                    : 'var(--htk-signal)'
                  : activeSession
                    ? 'var(--htk-info)'
                    : 'var(--htk-text-tertiary)'
              }
              size={5}
            />
            {activeSession
              ? sessionLive
                ? sessionPaused
                  ? 'paused'
                  : 'recording'
                : 'historical'
              : 'no session'}
          </span>
          {capture.error || daemonHook.error ? (
            <span className="truncate text-[var(--htk-danger)]">
              {capture.error ?? daemonHook.error}
            </span>
          ) : null}
          <span className="ml-auto">
            {appInfo ? `${appInfo.name} ${appInfo.version}` : 'HTK'}
          </span>
        </footer>
        <CommandPalette
          items={commandItems}
          recent="htk-react-command-recent"
          placeholder="Run a command or go to…"
        />
        {mocksOpen ? (
          <MocksOverlay daemon={daemon} onClose={() => setMocksOpen(false)} />
        ) : null}
        {shellNotice ? (
          <div className="fixed bottom-9 left-1/2 z-[70] flex max-w-[640px] -translate-x-1/2 items-center gap-3 rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] px-3 py-2 text-[12px] text-[var(--htk-text-primary)] shadow-xl">
            <span className="min-w-0 flex-1">{shellNotice}</span>
            <button
              type="button"
              onClick={() => setShellNotice(null)}
              className="text-[11px] text-[var(--htk-text-secondary)] hover:text-[var(--htk-text-primary)]"
            >
              Dismiss
            </button>
          </div>
        ) : null}
        {showShortcuts ? (
          <ShortcutSheet onClose={() => setShowShortcuts(false)} />
        ) : null}
      </div>
    </TooltipProvider>
  );
}
