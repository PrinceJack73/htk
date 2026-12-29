import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import {
  Check,
  CircleDashed,
  Copy,
  Monitor,
  Moon,
  RefreshCw,
  Sun,
} from 'lucide-react';
import type { AppInfo, DaemonState, DesktopSettings } from '@shared/contract';
import { Toggle } from '@/components/dialogs/DialogShell';
import { useThemeCircleTransition } from '@/components/motion/theme-toggle';
import { Tooltip } from '@/components/motion/tooltip';
import {
  AiAssistSettingsStore,
  AppearanceStore,
  TeamShareSettingsStore,
  bridgeSecrets,
  bridgeStorage,
  defaultAiAssistSettings,
  defaultDaemonSettings,
  defaultDesktopSettings,
  defaultTeamShareSettings,
  describeError,
  loadDaemonSettings,
  loadDesktopSettings,
  normalizeTeamRelayUrl,
  saveDaemonSettings,
  saveDesktopSettings,
  teamRelayUrlProblem,
  validateAiAssistSettings,
  validateDaemonSettings,
  validateTeamShareSettings,
  workspaceKeyProblem,
  type AiAssistSettings,
  type DaemonAppSettings,
  type TeamShareSettings,
} from '@/lib/stores';
import {
  sharedSyncStatusLabel,
  useSharedNotes,
} from '@/lib/use-shared-notes';
import { PluginsSection } from '@/screens/PluginsSection';
import { RequestlyPackagesSection } from '@/components/api/RequestlyPackagesSection';
import { DevicesPage } from '@/screens/DevicesPage';
import { SystemPage } from '@/screens/SystemPage';
import {
  ACCENT_COLORS,
  accentColorOption,
  applyAccentColor,
  storeAccentColor,
  type AccentColor,
} from '@/lib/accent';
import { cn } from '@/lib/utils';
import { APP_VERSION } from '@/lib/app-version';
import {
  claudeCodeCommand,
  loadMcpSettings,
  mcpServersConfig,
  parseAllowedHosts,
  saveMcpSettings,
  type McpSettings,
} from '@/lib/mcp-settings';

export { DevicesPage, SystemPage };

function SectionCard({
  title,
  description,
  right,
  children,
}: {
  title: string;
  description?: string;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      <div className="flex items-start gap-3 border-b border-[var(--htk-hairline)] px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            {title}
          </div>
          {description ? (
            <div className="mt-0.5 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
              {description}
            </div>
          ) : null}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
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
        <span
          className="font-mono text-[10px]"
          style={{ color: trailingColor ?? 'var(--htk-text-tertiary)' }}
        >
          {trailing}
        </span>
      ) : null}
    </div>
  );
}

const inputClass =
  'h-7 w-full rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)] disabled:opacity-50';

function Field({
  label,
  hint,
  value,
  onChange,
  disabled = false,
  placeholder,
  type = 'text',
  mono = true,
  textarea = false,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  type?: 'text' | 'password';
  mono?: boolean;
  textarea?: boolean;
}) {
  return (
    <label className="grid grid-cols-[200px_1fr] items-start gap-3 py-1">
      <span className="pt-0.5">
        <span className="block text-[11px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          {label}
        </span>
        {hint ? (
          <span className="mt-0.5 block font-mono text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
            {hint}
          </span>
        ) : null}
      </span>
      {textarea ? (
        <textarea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          rows={3}
          spellCheck={false}
          placeholder={placeholder}
          className={cn(
            'w-full resize-y rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] p-2 text-[12px] leading-5 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)] disabled:opacity-50',
            mono && 'htk-data',
          )}
        />
      ) : (
        <input
          type={type}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          placeholder={placeholder}
          className={cn(inputClass, mono && 'htk-data')}
        />
      )}
    </label>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="grid grid-cols-[200px_1fr] items-center gap-3 py-1">
      <span>
        <span className="block text-[11px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          {label}
        </span>
        <span className="mt-0.5 block font-mono text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
          {hint}
        </span>
      </span>
      <span>
        <Toggle checked={checked} onChange={onChange} disabled={disabled} label={label} />
      </span>
    </div>
  );
}

function ActionButton({
  children,
  onClick,
  disabled = false,
  variant = 'outline',
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  variant?: 'outline' | 'signal' | 'quiet' | 'danger';
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] outline-none transition-colors disabled:opacity-40',
        variant === 'signal' &&
          'border-[var(--htk-signal)] bg-[var(--htk-signal)] font-medium text-[#0a0b0d] hover:brightness-95',
        variant === 'outline' &&
          'border-[var(--htk-border-strong)] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]',
        variant === 'quiet' &&
          'border-transparent text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
        variant === 'danger' &&
          'border-[color-mix(in_srgb,var(--htk-danger)_45%,transparent)] text-[var(--htk-danger)] hover:bg-[color-mix(in_srgb,var(--htk-danger)_10%,transparent)]',
      )}
    >
      {children}
    </button>
  );
}

interface DaemonFormState {
  maxSessions: string;
  maxSessionExchanges: string;
  maxFramePayloadBytes: string;
  maxExchangePayloadBytes: string;
  pauseTimeoutSecs: string;
  pauseBodyLimitBytes: string;
  h3Listen: string;
  h3Svcb: boolean;
  h3ZeroRtt: boolean;
  h3Push: boolean;
  upstreamCas: string;
  maxBodyBytes: string;
}

function formFromDaemonSettings(settings: DaemonAppSettings): DaemonFormState {
  return {
    maxSessions: String(settings.maxSessions),
    maxSessionExchanges: String(settings.maxSessionExchanges),
    maxFramePayloadBytes: String(settings.maxFramePayloadBytes),
    maxExchangePayloadBytes: String(settings.maxExchangePayloadBytes),
    pauseTimeoutSecs: String(settings.pauseTimeoutSecs),
    pauseBodyLimitBytes: String(settings.pauseBodyLimitBytes),
    h3Listen: settings.h3Listen,
    h3Svcb: settings.h3Svcb,
    h3ZeroRtt: settings.h3ZeroRtt,
    h3Push: settings.h3Push,
    upstreamCas: settings.upstreamCas.join('\n'),
    maxBodyBytes: String(settings.maxBodyBytes),
  };
}

const initialDaemonForm = formFromDaemonSettings(defaultDaemonSettings);

export function SettingsPage({
  daemon,
  onRestartDaemon,
}: {
  daemon: DaemonState | null;
  onRestartDaemon: () => void;
}) {
  const online = daemon?.phase === 'connected';
  const daemonStatus = daemon?.status;
  const [info, setInfo] = useState<AppInfo | null>(null);
  const { theme, resolvedTheme, setTheme } = useTheme();
  const setThemeRef = useRef(setTheme);
  setThemeRef.current = setTheme;
  const setThemeWithCircle = useThemeCircleTransition({ start: 'center' });
  const [mounted, setMounted] = useState(false);
  const [accent, setAccent] = useState<AccentColor>('signal');
  const [appearanceReady, setAppearanceReady] = useState(false);
  const [appearanceNotice, setAppearanceNotice] = useState<string | null>(null);
  const lastPersistedTheme = useRef<'system' | 'dark' | 'light'>('system');

  const appearanceStore = useMemo(() => new AppearanceStore(bridgeStorage()), []);
  const teamStore = useMemo(
    () => new TeamShareSettingsStore(bridgeStorage(), bridgeSecrets()),
    [],
  );
  const aiStore = useMemo(
    () => new AiAssistSettingsStore(bridgeStorage(), bridgeSecrets()),
    [],
  );

  const desktopAvailable =
    typeof window !== 'undefined' && Boolean(window.htk?.desktop?.getSettings);
  const [desktop, setDesktop] = useState<DesktopSettings>({
    ...defaultDesktopSettings,
  });
  const [desktopBusy, setDesktopBusy] = useState(false);
  const [desktopError, setDesktopError] = useState<string | null>(null);

  const [daemonForm, setDaemonForm] = useState<DaemonFormState>(initialDaemonForm);
  const [daemonLoading, setDaemonLoading] = useState(false);
  const [daemonSaving, setDaemonSaving] = useState(false);
  const [daemonError, setDaemonError] = useState<string | null>(null);
  const [daemonStatusMessage, setDaemonStatusMessage] = useState<string | null>(null);

  const [teamEnabled, setTeamEnabled] = useState(defaultTeamShareSettings.enabled);
  const [teamRelayUrl, setTeamRelayUrl] = useState(defaultTeamShareSettings.relayUrl);
  const [teamSharedNotesEnabled, setTeamSharedNotesEnabled] = useState(
    defaultTeamShareSettings.sharedNotesEnabled,
  );
  const [teamWorkspaceKey, setTeamWorkspaceKey] = useState(
    defaultTeamShareSettings.workspaceKey,
  );
  const [teamDisplayName, setTeamDisplayName] = useState('');
  const [teamToken, setTeamToken] = useState('');
  const [teamTokenStored, setTeamTokenStored] = useState(false);
  const [teamLoading, setTeamLoading] = useState(false);
  const [teamSaving, setTeamSaving] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);
  const [teamStatus, setTeamStatus] = useState<string | null>(null);
  const sharedNotes = useSharedNotes();
  const sharedNotesSnapshot = sharedNotes.snapshot;
  const identityLoadedRef = useRef(false);

  useEffect(() => {
    if (!sharedNotesSnapshot.ready || identityLoadedRef.current) return;
    identityLoadedRef.current = true;
    setTeamDisplayName(sharedNotesSnapshot.identity.name);
  }, [sharedNotesSnapshot.ready, sharedNotesSnapshot.identity.name]);

  const [aiEnabled, setAiEnabled] = useState(defaultAiAssistSettings.enabled);
  const [aiBaseUrl, setAiBaseUrl] = useState(defaultAiAssistSettings.baseUrl);
  const [aiModel, setAiModel] = useState(defaultAiAssistSettings.model);
  const [aiKey, setAiKey] = useState('');
  const [aiKeyStored, setAiKeyStored] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiSaving, setAiSaving] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<string | null>(null);

  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    setMounted(true);
    const infoApi = typeof window !== 'undefined' ? window.htk?.app : undefined;
    if (infoApi?.info) {
      void infoApi
        .info()
        .then(setInfo)
        .catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let initialTheme: 'system' | 'dark' | 'light' = 'system';
      try {
        const stored = await appearanceStore.loadOrNull();
        if (cancelled) return;
        if (stored) initialTheme = stored;
      } catch (err) {
        if (!cancelled) {
          setAppearanceNotice(`Theme preference could not be loaded: ${describeError(err)}`);
        }
      }
      let initialAccent: AccentColor = 'signal';
      try {
        const storedAccent = await appearanceStore.loadAccent();
        if (cancelled) return;
        if (storedAccent) initialAccent = storedAccent;
      } catch {
        // Fall back to the default primary color.
      }
      let loadedDesktop: DesktopSettings = { ...defaultDesktopSettings };
      try {
        loadedDesktop = await loadDesktopSettings();
        if (cancelled) return;
        setDesktop(loadedDesktop);
      } catch {
        // Desktop settings fall back to defaults.
      }
      if (!cancelled) {
        if (initialTheme === 'system' && desktopAvailable && loadedDesktop.theme !== 'system') {
          initialTheme = loadedDesktop.theme;
        }
        lastPersistedTheme.current = initialTheme;
        setAccent(initialAccent);
        applyAccentColor(initialAccent);
        storeAccentColor(initialAccent);
        setThemeRef.current(initialTheme);
        setAppearanceReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [appearanceStore, desktopAvailable]);

  // Keep ui.json and desktop settings in sync when next-themes is changed
  // elsewhere (for example by the rail theme toggle).
  useEffect(() => {
    if (!mounted || !appearanceReady) return;
    if (theme !== 'system' && theme !== 'dark' && theme !== 'light') return;
    if (theme === lastPersistedTheme.current) return;
    lastPersistedTheme.current = theme;
    void appearanceStore.save(theme).catch((err) => {
      setAppearanceNotice(
        `The theme applies now but could not be saved: ${describeError(err)}`,
      );
    });
    if (desktopAvailable) {
      void saveDesktopSettings({ theme })
        .then(setDesktop)
        .catch(() => undefined);
    }
  }, [appearanceStore, appearanceReady, desktopAvailable, mounted, theme]);

  const chooseTheme = async (next: 'system' | 'dark' | 'light') => {
    lastPersistedTheme.current = next;
    setThemeWithCircle(next);
    setAppearanceNotice(null);
    try {
      await appearanceStore.save(next);
    } catch (err) {
      setAppearanceNotice(
        `The theme applies now but could not be saved: ${describeError(err)}`,
      );
    }
    if (desktopAvailable) {
      try {
        const saved = await saveDesktopSettings({ theme: next });
        setDesktop(saved);
      } catch {
        // Theme still applies via next-themes.
      }
    }
  };

  const chooseAccent = async (next: AccentColor) => {
    setAccent(next);
    applyAccentColor(next);
    storeAccentColor(next);
    setAppearanceNotice(null);
    try {
      await appearanceStore.saveAccent(next);
    } catch (err) {
      setAppearanceNotice(
        `Primary color applies now but could not be saved: ${describeError(err)}`,
      );
    }
  };

  const updateDesktop = async (patch: Partial<DesktopSettings>) => {
    if (!desktopAvailable || desktopBusy) return;
    setDesktopBusy(true);
    setDesktopError(null);
    try {
      const saved = await saveDesktopSettings(patch);
      setDesktop(saved);
    } catch (err) {
      setDesktopError(`Could not save desktop settings: ${describeError(err)}`);
    } finally {
      setDesktopBusy(false);
    }
  };

  const loadDaemon = useCallback(async () => {
    if (!online) return;
    setDaemonLoading(true);
    setDaemonError(null);
    setDaemonStatusMessage(null);
    try {
      const loaded = await loadDaemonSettings();
      setDaemonForm(formFromDaemonSettings(loaded));
    } catch (err) {
      setDaemonError(`Could not load settings: ${describeError(err)}`);
    } finally {
      setDaemonLoading(false);
    }
  }, [online]);

  useEffect(() => {
    if (online) void loadDaemon();
  }, [online, loadDaemon]);

  const saveDaemon = async () => {
    if (!online || daemonSaving) return;
    const parse = (raw: string): number | null => {
      const value = raw.trim();
      if (!/^-?\d+$/.test(value)) return null;
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const maxSessions = parse(daemonForm.maxSessions);
    const maxSessionExchanges = parse(daemonForm.maxSessionExchanges);
    const maxFramePayloadBytes = parse(daemonForm.maxFramePayloadBytes);
    const maxExchangePayloadBytes = parse(daemonForm.maxExchangePayloadBytes);
    const pauseTimeoutSecs = parse(daemonForm.pauseTimeoutSecs);
    const pauseBodyLimitBytes = parse(daemonForm.pauseBodyLimitBytes);
    const maxBodyBytes = parse(daemonForm.maxBodyBytes);
    if (
      maxSessions === null ||
      maxSessionExchanges === null ||
      maxFramePayloadBytes === null ||
      maxExchangePayloadBytes === null ||
      pauseTimeoutSecs === null ||
      pauseBodyLimitBytes === null ||
      maxBodyBytes === null
    ) {
      setDaemonError('Every numeric setting must be a whole number');
      setDaemonStatusMessage(null);
      return;
    }
    const next: DaemonAppSettings = {
      maxSessions,
      maxSessionExchanges,
      maxFramePayloadBytes,
      maxExchangePayloadBytes,
      pauseTimeoutSecs,
      pauseBodyLimitBytes,
      h3Listen: daemonForm.h3Listen.trim(),
      h3Svcb: daemonForm.h3Svcb,
      h3ZeroRtt: daemonForm.h3ZeroRtt,
      h3Push: daemonForm.h3Push,
      upstreamCas: daemonForm.upstreamCas
        .split(/[\n,]/)
        .map((line) => line.trim())
        .filter(Boolean),
      maxBodyBytes,
    };
    const problem = validateDaemonSettings(next);
    if (problem) {
      setDaemonError(problem);
      setDaemonStatusMessage(null);
      return;
    }
    setDaemonSaving(true);
    setDaemonError(null);
    setDaemonStatusMessage(null);
    try {
      const saved = await saveDaemonSettings(next);
      setDaemonForm(formFromDaemonSettings(saved));
      setDaemonStatusMessage('Saved. Restart the daemon to apply these values.');
    } catch (err) {
      setDaemonError(`Could not save settings: ${describeError(err)}`);
    } finally {
      setDaemonSaving(false);
    }
  };

  const loadTeamShare = useCallback(async () => {
    setTeamLoading(true);
    setTeamError(null);
    try {
      const settings = await teamStore.load();
      const token = await teamStore.readToken();
      setTeamEnabled(settings.enabled);
      setTeamRelayUrl(settings.relayUrl);
      setTeamSharedNotesEnabled(settings.sharedNotesEnabled);
      setTeamWorkspaceKey(settings.workspaceKey);
      setTeamTokenStored(Boolean(token && token.trim()));
      setTeamToken('');
      setTeamStatus(null);
    } catch (err) {
      setTeamError(`Could not load team sharing settings: ${describeError(err)}`);
    } finally {
      setTeamLoading(false);
    }
  }, [teamStore]);

  const loadAi = useCallback(async () => {
    setAiLoading(true);
    setAiError(null);
    try {
      const settings = await aiStore.load();
      const key = await aiStore.readKey();
      setAiEnabled(settings.enabled);
      setAiBaseUrl(settings.baseUrl);
      setAiModel(settings.model);
      setAiKeyStored(Boolean(key && key.trim()));
      setAiKey('');
      setAiStatus(null);
    } catch (err) {
      setAiError(`Could not load AI settings: ${describeError(err)}`);
    } finally {
      setAiLoading(false);
    }
  }, [aiStore]);

  useEffect(() => {
    void loadTeamShare();
    void loadAi();
  }, [loadTeamShare, loadAi]);

  const saveTeamShare = async () => {
    if (teamSaving) return;
    const settings: TeamShareSettings = {
      enabled: teamEnabled,
      relayUrl: normalizeTeamRelayUrl(teamRelayUrl),
      sharedNotesEnabled: teamSharedNotesEnabled,
      workspaceKey: teamWorkspaceKey.trim(),
    };
    const problem = validateTeamShareSettings(settings);
    if (problem) {
      setTeamError(problem);
      setTeamStatus(null);
      return;
    }
    setTeamSaving(true);
    setTeamError(null);
    setTeamStatus(null);
    try {
      await teamStore.save(settings);
      let stored = teamTokenStored;
      const token = teamToken.trim();
      if (token) {
        stored = await teamStore.writeToken(token);
        if (!stored) throw new Error('The secret store did not accept the team sharing token.');
      }
      await sharedNotes.setIdentityName(teamDisplayName);
      await sharedNotes.reloadConfig();
      setTeamRelayUrl(settings.relayUrl);
      setTeamSharedNotesEnabled(settings.sharedNotesEnabled);
      setTeamWorkspaceKey(settings.workspaceKey);
      setTeamTokenStored(stored);
      setTeamToken('');
      setTeamStatus('Team sharing settings saved.');
    } catch (err) {
      setTeamError(`Could not save team sharing settings: ${describeError(err)}`);
    } finally {
      setTeamSaving(false);
    }
  };

  const clearTeamToken = async () => {
    try {
      await teamStore.clearToken();
      await sharedNotes.reloadConfig();
      setTeamTokenStored(false);
      setTeamToken('');
      setTeamStatus('Team sharing token removed.');
      setTeamError(null);
    } catch (err) {
      setTeamError(`Could not remove the team sharing token: ${describeError(err)}`);
    }
  };

  const saveAi = async () => {
    if (aiSaving) return;
    const settings: AiAssistSettings = {
      enabled: aiEnabled,
      baseUrl: aiBaseUrl.trim(),
      model: aiModel.trim(),
    };
    const problem = validateAiAssistSettings(settings);
    if (problem) {
      setAiError(problem);
      setAiStatus(null);
      return;
    }
    setAiSaving(true);
    setAiError(null);
    setAiStatus(null);
    try {
      await aiStore.save(settings);
      let stored = aiKeyStored;
      const key = aiKey.trim();
      if (key) {
        stored = await aiStore.writeKey(key);
        if (!stored) throw new Error('The secret store did not accept the API key.');
      }
      setAiKeyStored(stored);
      setAiKey('');
      setAiStatus('AI settings saved.');
    } catch (err) {
      setAiError(`Could not save AI settings: ${describeError(err)}`);
    } finally {
      setAiSaving(false);
    }
  };

  const clearAiKey = async () => {
    try {
      await aiStore.clearKey();
      setAiKeyStored(false);
      setAiKey('');
      setAiStatus('API key removed.');
      setAiError(null);
    } catch (err) {
      setAiError(`Could not remove the API key: ${describeError(err)}`);
    }
  };

  const copy = async (field: string, value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(field);
      window.setTimeout(() => setCopied((current) => (current === field ? null : current)), 1500);
    } catch {
      // Ignore clipboard failures in previews.
    }
  };

  const proxyEndpoint = daemonStatus
    ? `${daemonStatus.proxyHost}:${daemonStatus.proxyPort}`
    : 'Not connected';
  const h3Endpoint = daemonStatus?.h3Address || 'Disabled';
  const platformKind = (info?.platform ?? '').toLowerCase();
  const isWindows = platformKind.includes('win');
  const isMac = platformKind.includes('darwin') || platformKind.includes('mac');
  const daemonVersion =
    (daemon?.message?.match(/\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/) ?? [])[0] ?? '';

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <span className="text-[13px] font-semibold text-[var(--htk-text-primary)]">
          Settings
        </span>
        <span className="truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          Daemon defaults, local paths and desktop integration · restart required for daemon changes
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-[860px] space-y-3 p-4">
          <SectionCard title="About">
            <Row
              label="App"
              value={info ? `${info.name} ${info.version}` : `HTK ${APP_VERSION}`}
            />
            <Row
              label="Daemon version"
              value={
                daemon
                  ? daemonVersion || daemon.message || (online ? 'connected' : daemon.phase)
                  : 'Not connected'
              }
              mono={Boolean(daemonVersion)}
              trailing={
                daemon ? (daemon.owned ? `Managed (pid ${daemon.pid ?? '?'})` : 'External') : 'Offline'
              }
              trailingColor={
                online ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'
              }
            />
            <Row label="Platform" value={info?.platform ?? ''} />
            <Row label="Electron" value={info?.electron ?? ''} />
            <Row label="Chromium" value={info?.chrome ?? ''} />
            <Row label="Node" value={info?.node ?? ''} />
            <Row label="Data directory" value={info?.dataDirectory ?? ''} />
          </SectionCard>

          <SectionCard title="System paths">
            <Row
              label="Daemon proxy"
              value={proxyEndpoint}
              trailing={online ? 'Connected' : 'Offline'}
              trailingColor={online ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'}
            />
            <Row
              label="HTTP/3 (QUIC)"
              value={h3Endpoint}
              trailing={h3Endpoint === 'Disabled' ? undefined : 'Direct'}
            />
            <Row label="Store path" value={daemonStatus?.storePath ?? '~/.htk/store'} />
            <Row label="CA certificate" value={daemonStatus?.caPath ?? ''} />
            <Row label="Plugins" value="~/.htk/plugins.json" />
            <Row label="Cookie jar" value="~/.htk/cookies.json" />
            <Row label="Daemon config" value="~/.htk/config.json" />
            <Row label="Appearance" value="~/.htk/ui.json" />
            <Row label="Team sharing" value="~/.htk/team_share.json · token in secrets" mono={false} />
            <Row label="AI assist" value="~/.htk/ai_assist.json · key in secrets" mono={false} />
            <Row label="Requestly packages" value="~/.htk/requestly-modules/node_modules" />
            <Row label="Control endpoint" value={daemon ? `${daemon.host}:${daemon.port}` : ''} />
            <Row label="Daemon binary" value={daemon?.binaryPath ?? ''} />
            <Row label="Managed log" value={daemon?.logPath ?? ''} />
          </SectionCard>

          <SectionCard title="Appearance">
            <div className="p-3">
              <p className="mb-2 text-[12px] leading-5 text-[var(--htk-text-tertiary)]">
                Theme changes apply immediately. System follows the{' '}
                {isWindows ? 'Windows' : isMac ? 'macOS' : 'desktop'} appearance;
                the rail toggle switches between dark and light. Saved to
                ~/.htk/ui.json and synced to the desktop shell.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {(
                  [
                    { value: 'system', label: 'System', icon: <Monitor size={13} /> },
                    { value: 'dark', label: 'Dark', icon: <Moon size={13} /> },
                    { value: 'light', label: 'Light', icon: <Sun size={13} /> },
                  ] as const
                ).map((option) => {
                  const active = mounted && theme === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => void chooseTheme(option.value)}
                      className={cn(
                        'inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-[12px] outline-none transition-colors',
                        active
                          ? 'border-[var(--htk-signal)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                          : 'border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
                      )}
                    >
                      {active ? option.icon : null}
                      {option.label}
                    </button>
                  );
                })}
              </div>
              <div className="mt-4 border-t border-[var(--htk-hairline)] pt-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <div className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                      Primary color
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--htk-text-tertiary)]">
                      Used for primary actions, active states, links and highlights.
                    </div>
                  </div>
                  <span className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 py-1 font-mono text-[10px] text-[var(--htk-text-secondary)]">
                    {accentColorOption(accent).label}
                  </span>
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  {ACCENT_COLORS.map((option) => {
                    const palette =
                      resolvedTheme === 'light' ? option.light : option.dark;
                    const active = mounted && accent === option.id;
                    return (
                      <Tooltip key={option.id} content={option.label} delay={150}>
                        <button
                          type="button"
                          aria-label={`Primary color: ${option.label}`}
                          aria-pressed={active}
                          onClick={() => void chooseAccent(option.id)}
                          className={cn(
                            'flex h-8 w-8 items-center justify-center rounded-full border transition-all outline-none',
                            active
                              ? 'scale-105 border-[var(--htk-text-primary)] bg-[var(--htk-raised)]'
                              : 'border-[var(--htk-hairline)] hover:scale-105 hover:border-[var(--htk-border-strong)] hover:bg-[var(--htk-raised)]',
                          )}
                        >
                          <span
                            className="flex h-5 w-5 items-center justify-center rounded-full"
                            style={{ backgroundColor: palette.swatch }}
                          >
                            {active ? (
                              <Check
                                size={12}
                                strokeWidth={3}
                                style={{ color: palette.check }}
                              />
                            ) : null}
                          </span>
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>
              </div>
              {appearanceNotice ? (
                <div className="mt-2 text-[11px] leading-5 text-[var(--htk-warn)]">
                  {appearanceNotice}
                </div>
              ) : null}
            </div>
          </SectionCard>

          <SectionCard
            title="Application"
            description={
              isWindows
                ? "Startup and tray behaviour applies immediately. Launch at login adds HTK to the current user's Windows startup items; close-to-tray keeps HTK running in the notification area when the window is closed."
                : 'Menu bar and login behaviour applies immediately. Menu bar mode hides the Dock icon; close-to-tray keeps HTK running when the window is closed.'
            }
          >
            <div className="p-3 pt-2">
              <ToggleRow
                label="Launch at login"
                hint={
                  isMac
                    ? 'Start HTK when you sign in · requires macOS 13 or later'
                    : 'Start HTK when you sign in'
                }
                checked={desktop.launchAtLogin}
                onChange={(value) => void updateDesktop({ launchAtLogin: value })}
                disabled={!desktopAvailable || desktopBusy}
              />
              {!isWindows ? (
                <ToggleRow
                  label="Menu bar mode"
                  hint="Hide the Dock icon, keep the status item"
                  checked={desktop.menuBarMode}
                  onChange={(value) => void updateDesktop({ menuBarMode: value })}
                  disabled={!desktopAvailable || desktopBusy}
                />
              ) : null}
              <ToggleRow
                label="Close to tray"
                hint={
                  isWindows
                    ? 'Keep running in the notification area when the window is closed'
                    : 'Keep running when the window is closed'
                }
                checked={desktop.closeToTray}
                onChange={(value) => void updateDesktop({ closeToTray: value })}
                disabled={!desktopAvailable || desktopBusy}
              />
              {!desktopAvailable ? (
                <div className="mt-1 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
                  The native tray/menu bar shell is unavailable in this build or
                  preview.
                </div>
              ) : null}
              {desktopError ? (
                <div className="mt-1 text-[11px] text-[var(--htk-danger)]">{desktopError}</div>
              ) : null}
            </div>
          </SectionCard>

          <SectionCard
            title="Daemon control"
            description="Restart stops the daemon this app started, starts a fresh one and reconnects. A daemon started outside HTK is never stopped."
          >
            <div className="flex flex-wrap items-center gap-2 p-3">
              <ActionButton onClick={onRestartDaemon}>
                <RefreshCw size={12} /> Restart daemon
              </ActionButton>
              <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {daemon
                  ? `${daemon.owned ? 'managed' : 'external'} · ${daemon.phase} · ${daemon.host}:${daemon.port}`
                  : 'no daemon state'}
              </span>
            </div>
          </SectionCard>

          <SectionCard
            title="Team sharing (optional)"
            description={`Upload encrypted team bundles and optionally share capture annotations and API team comments through your own relay. Bundle passphrases never leave this machine; shared notes are sent to the relay as plain JSON (use an HTTPS relay) only when shared notes are enabled. Relay URL, workspace key and your local display name live in ~/.htk/team_share.json and ~/.htk/team_identity.json; the optional bearer token is stored in the secret store. Sharing is off by default.`}
            right={
              teamLoading ? (
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  Loading…
                </span>
              ) : undefined
            }
          >
            <div className="p-3 pt-2">
              <ToggleRow
                label="Enable relay sharing"
                hint="Off by default; encrypted bundle uploads only on explicit action"
                checked={teamEnabled}
                onChange={(value) => {
                  setTeamEnabled(value);
                  setTeamError(null);
                  setTeamStatus(null);
                }}
                disabled={teamLoading || teamSaving}
              />
              <ToggleRow
                label="Enable shared annotations & team notes"
                hint="Opt-in; shares note/tag text, comment text and author name/id only — no capture URLs, headers, bodies or tokens"
                checked={teamSharedNotesEnabled}
                onChange={(value) => {
                  setTeamSharedNotesEnabled(value);
                  setTeamError(null);
                  setTeamStatus(null);
                }}
                disabled={teamLoading || teamSaving}
              />
              <Field
                label="Relay base URL"
                hint="e.g. https://relay.example.com"
                value={teamRelayUrl}
                onChange={(value) => {
                  setTeamRelayUrl(value);
                  setTeamError(null);
                }}
                placeholder="https://relay.example.com"
                disabled={teamLoading || teamSaving}
              />
              <Field
                label="Workspace key"
                hint="Namespace collection on the relay; use the same key and token on every device"
                value={teamWorkspaceKey}
                onChange={(value) => {
                  setTeamWorkspaceKey(value);
                  setTeamError(null);
                }}
                placeholder="team-default"
                disabled={teamLoading || teamSaving}
              />
              <Field
                label="Your display name"
                hint="Stored locally in ~/.htk/team_identity.json (not a secret); shown as author on shared notes"
                value={teamDisplayName}
                onChange={(value) => {
                  setTeamDisplayName(value);
                  setTeamError(null);
                }}
                placeholder="You"
                mono={false}
                disabled={teamLoading || teamSaving}
              />
              <Field
                label="Bearer token (optional)"
                hint={
                  teamTokenStored
                    ? 'Stored in the secret store; enter a value to replace it'
                    : 'Not stored; write-only'
                }
                value={teamToken}
                onChange={(value) => {
                  setTeamToken(value);
                  setTeamError(null);
                }}
                type="password"
                mono={false}
                disabled={teamLoading || teamSaving}
              />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <ActionButton
                  onClick={() => void saveTeamShare()}
                  disabled={teamLoading || teamSaving}
                >
                  {teamSaving ? 'Saving…' : 'Save team sharing'}
                </ActionButton>
                <ActionButton
                  variant="quiet"
                  onClick={() => void clearTeamToken()}
                  disabled={!teamTokenStored || teamSaving}
                >
                  Remove token
                </ActionButton>
                <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {teamRelayUrl.trim() && teamRelayUrlProblem(teamRelayUrl.trim())
                    ? teamRelayUrlProblem(teamRelayUrl.trim())
                    : teamSharedNotesEnabled && workspaceKeyProblem(teamWorkspaceKey)
                      ? workspaceKeyProblem(teamWorkspaceKey)
                      : ''}
                </span>
              </div>
              {teamStatus ? (
                <div className="mt-1.5 font-mono text-[11px] text-[var(--htk-signal)]">
                  {teamStatus}
                </div>
              ) : null}
              {teamError ? (
                <div className="mt-1.5 font-mono text-[11px] text-[var(--htk-danger)]">
                  {teamError}
                </div>
              ) : null}
              <div className="mt-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                    Shared notes sync
                  </span>
                  <span className="font-mono text-[11px] text-[var(--htk-text-secondary)]">
                    {sharedSyncStatusLabel(sharedNotesSnapshot)}
                  </span>
                  {sharedNotesSnapshot.workspaceKey ? (
                    <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                      workspace {sharedNotesSnapshot.workspaceKey}
                    </span>
                  ) : null}
                  <div className="ml-auto">
                    <ActionButton
                      variant="quiet"
                      onClick={() => void sharedNotes.syncNow()}
                      disabled={!sharedNotesSnapshot.enabled || sharedNotesSnapshot.syncing}
                    >
                      <RefreshCw size={12} />
                      {sharedNotesSnapshot.syncing ? 'Syncing…' : 'Sync now'}
                    </ActionButton>
                  </div>
                </div>
                <div className="mt-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {sharedNotesSnapshot.lastSyncAtUnixMs
                    ? `Last sync ${new Date(sharedNotesSnapshot.lastSyncAtUnixMs).toLocaleString()}`
                    : 'Not synced yet'}
                  {` · ${sharedNotesSnapshot.pendingCount} pending · ${sharedNotesSnapshot.conflictCount} conflict${sharedNotesSnapshot.conflictCount === 1 ? '' : 's'}`}
                </div>
                {sharedNotesSnapshot.lastSyncError ? (
                  <div className="mt-1.5 flex items-start gap-2 font-mono text-[11px] text-[var(--htk-danger)]">
                    <span className="min-w-0 flex-1 break-words">
                      {sharedNotesSnapshot.lastSyncError}
                    </span>
                    <ActionButton
                      variant="quiet"
                      onClick={() => void sharedNotes.dismissSyncError()}
                    >
                      Dismiss
                    </ActionButton>
                  </div>
                ) : null}
                {Object.values(sharedNotesSnapshot.state.conflicts).length > 0 ? (
                  <div className="mt-2 space-y-1.5">
                    {Object.values(sharedNotesSnapshot.state.conflicts).map((conflict) => (
                      <div
                        key={conflict.id}
                        className="flex items-start gap-2 rounded border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2 py-1.5"
                      >
                        <span className="min-w-0 flex-1 text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                          {conflict.message}
                        </span>
                        <ActionButton
                          variant="quiet"
                          onClick={() => void sharedNotes.dismissConflict(conflict.id)}
                        >
                          Dismiss
                        </ActionButton>
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="mt-1.5 text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
                  Capture notes sync by method + host + path (query strings are
                  never shared); API comments sync by saved collection and
                  request ids. Saved notes/comments persist locally in
                  ~/.htk/shared_notes.json and queue offline edits until the
                  relay is reachable or Sync now is pressed.
                </div>
              </div>
            </div>
          </SectionCard>

          <SectionCard
            title="AI assist (optional)"
            description={`Local explain always works offline. Enabling a model provider sends only the redacted explanation, after a preview and explicit Send. The API key is stored in the secret store; the URL and model live in ~/.htk/ai_assist.json.`}
            right={
              aiLoading ? (
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  Loading…
                </span>
              ) : undefined
            }
          >
            <div className="p-3 pt-2">
              <ToggleRow
                label="Enable model assist"
                hint="Off by default; every send shows a preview"
                checked={aiEnabled}
                onChange={(value) => {
                  setAiEnabled(value);
                  setAiError(null);
                  setAiStatus(null);
                }}
                disabled={aiLoading || aiSaving}
              />
              <Field
                label="Provider base URL"
                hint="OpenAI-compatible, e.g. https://api.openai.com/v1"
                value={aiBaseUrl}
                onChange={(value) => {
                  setAiBaseUrl(value);
                  setAiError(null);
                }}
                placeholder="https://api.openai.com/v1"
                disabled={aiLoading || aiSaving}
              />
              <Field
                label="Model"
                hint="Required when model assist is enabled"
                value={aiModel}
                onChange={(value) => {
                  setAiModel(value);
                  setAiError(null);
                }}
                placeholder="gpt-4o-mini"
                disabled={aiLoading || aiSaving}
              />
              <Field
                label="API key"
                hint={
                  aiKeyStored
                    ? 'Stored in the secret store; enter a value to replace it'
                    : 'Not stored; write-only'
                }
                value={aiKey}
                onChange={(value) => {
                  setAiKey(value);
                  setAiError(null);
                }}
                type="password"
                mono={false}
                disabled={aiLoading || aiSaving}
              />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <ActionButton
                  onClick={() => void saveAi()}
                  disabled={aiLoading || aiSaving}
                >
                  {aiSaving ? 'Saving…' : 'Save AI settings'}
                </ActionButton>
                <ActionButton
                  variant="quiet"
                  onClick={() => void clearAiKey()}
                  disabled={!aiKeyStored || aiSaving}
                >
                  Remove key
                </ActionButton>
              </div>
              {aiStatus ? (
                <div className="mt-1.5 font-mono text-[11px] text-[var(--htk-signal)]">
                  {aiStatus}
                </div>
              ) : null}
              {aiError ? (
                <div className="mt-1.5 font-mono text-[11px] text-[var(--htk-danger)]">
                  {aiError}
                </div>
              ) : null}
            </div>
          </SectionCard>

          <AiAccessSection htkPath={info?.htkPath ?? null} />

          <PluginsSection />

          <RequestlyPackagesSection />

          <SectionCard
            title="Daemon settings"
            description="Saved to ~/.htk/config.json. The daemon reads these at startup; restart it to apply changes. Flags passed to `htk daemon` still win over the file."
            right={
              daemonLoading ? (
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  Loading…
                </span>
              ) : undefined
            }
          >
            <div className="p-3 pt-2">
              <Field
                label="Max finished sessions"
                hint="0 keeps every session"
                value={daemonForm.maxSessions}
                onChange={(value) => setDaemonForm({ ...daemonForm, maxSessions: value })}
                disabled={!online || daemonSaving}
              />
              <Field
                label="Max exchanges per session"
                hint="0 keeps every exchange"
                value={daemonForm.maxSessionExchanges}
                onChange={(value) =>
                  setDaemonForm({ ...daemonForm, maxSessionExchanges: value })
                }
                disabled={!online || daemonSaving}
              />
              <Field
                label="WS frame payload bytes"
                hint="0 stores no payloads"
                value={daemonForm.maxFramePayloadBytes}
                onChange={(value) =>
                  setDaemonForm({ ...daemonForm, maxFramePayloadBytes: value })
                }
                disabled={!online || daemonSaving}
              />
              <Field
                label="WS exchange payload bytes"
                hint="total per exchange; 0 stores no payloads"
                value={daemonForm.maxExchangePayloadBytes}
                onChange={(value) =>
                  setDaemonForm({ ...daemonForm, maxExchangePayloadBytes: value })
                }
                disabled={!online || daemonSaving}
              />
              <Field
                label="Breakpoint timeout (s)"
                hint="1-3600"
                value={daemonForm.pauseTimeoutSecs}
                onChange={(value) =>
                  setDaemonForm({ ...daemonForm, pauseTimeoutSecs: value })
                }
                disabled={!online || daemonSaving}
              />
              <Field
                label="Breakpoint body bytes"
                hint="buffered response body cap; 0 keeps none"
                value={daemonForm.pauseBodyLimitBytes}
                onChange={(value) =>
                  setDaemonForm({ ...daemonForm, pauseBodyLimitBytes: value })
                }
                disabled={!online || daemonSaving}
              />
              <Field
                label="HTTP/3 listener"
                hint="host:port, or off"
                value={daemonForm.h3Listen}
                onChange={(value) => setDaemonForm({ ...daemonForm, h3Listen: value })}
                disabled={!online || daemonSaving}
              />
              <ToggleRow
                label="SVCB discovery"
                hint="Prefer HTTPS/SVCB records advertising h3"
                checked={daemonForm.h3Svcb}
                onChange={(value) => setDaemonForm({ ...daemonForm, h3Svcb: value })}
                disabled={!online || daemonSaving}
              />
              <ToggleRow
                label="HTTP/3 0-RTT"
                hint="Replay bodyless GET/HEAD during resumption"
                checked={daemonForm.h3ZeroRtt}
                onChange={(value) => setDaemonForm({ ...daemonForm, h3ZeroRtt: value })}
                disabled={!online || daemonSaving}
              />
              <ToggleRow
                label="HTTP/3 server push"
                hint="Capture pushed responses as child exchanges"
                checked={daemonForm.h3Push}
                onChange={(value) => setDaemonForm({ ...daemonForm, h3Push: value })}
                disabled={!online || daemonSaving}
              />
              <Field
                label="Upstream CA paths"
                hint="one PEM path per line"
                value={daemonForm.upstreamCas}
                onChange={(value) => setDaemonForm({ ...daemonForm, upstreamCas: value })}
                textarea
                disabled={!online || daemonSaving}
              />
              <Field
                label="Max body bytes"
                hint="buffer limit for rules and pauses"
                value={daemonForm.maxBodyBytes}
                onChange={(value) => setDaemonForm({ ...daemonForm, maxBodyBytes: value })}
                disabled={!online || daemonSaving}
              />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <ActionButton
                  variant="signal"
                  onClick={() => void saveDaemon()}
                  disabled={!online || daemonSaving}
                >
                  {daemonSaving ? 'Saving…' : 'Save'}
                </ActionButton>
                <ActionButton
                  variant="quiet"
                  onClick={() => void loadDaemon()}
                  disabled={!online || daemonSaving}
                >
                  Reload
                </ActionButton>
                {daemonStatusMessage ? (
                  <span className="ml-auto font-mono text-[11px] text-[var(--htk-signal)]">
                    {daemonStatusMessage}
                  </span>
                ) : null}
              </div>
              {daemonError ? (
                <div className="mt-1.5 font-mono text-[11px] text-[var(--htk-danger)]">
                  {daemonError}
                </div>
              ) : null}
              {!online ? (
                <div className="mt-2 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
                  Connect to the daemon to edit settings. The values shown are
                  the built-in defaults.
                </div>
              ) : null}
            </div>
          </SectionCard>

          <SectionCard title="Local data paths">
            <Row label="Data directory" value={info?.dataDirectory ?? ''} />
            <Row label="Plugins" value="~/.htk/plugins.json" />
            <Row label="Cookies" value="~/.htk/cookies.json" />
            <Row label="Appearance" value="~/.htk/ui.json" />
            <Row label="Team sharing" value="~/.htk/team_share.json" />
            <Row label="Shared notes cache" value="~/.htk/shared_notes.json" />
            <Row label="Local identity" value="~/.htk/team_identity.json" />
            <Row label="AI assist" value="~/.htk/ai_assist.json" />
            <Row label="Proto schemas" value="~/.htk/proto_schemas.json" />
            <Row
              label="CA certificate"
              value={daemonStatus?.caPath ?? ''}
              trailing={daemonStatus?.caPath ? (copied === 'ca' ? 'Copied' : 'Copy') : undefined}
            />
            {daemonStatus?.caPath ? (
              <div className="px-3 py-2">
                <ActionButton
                  variant="quiet"
                  onClick={() => void copy('ca', daemonStatus.caPath)}
                >
                  {copied === 'ca' ? <Check size={12} /> : <Copy size={12} />}
                  {copied === 'ca' ? 'Copied CA path' : 'Copy CA path'}
                </ActionButton>
              </div>
            ) : null}
          </SectionCard>

          <MigrationStatus />
        </div>
      </div>
    </div>
  );
}

function AiAccessSection({ htkPath }: { htkPath: string | null }) {
  const [settings, setSettings] = useState<McpSettings | null>(null);
  const [hosts, setHosts] = useState('');
  const [trafficHosts, setTrafficHosts] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void loadMcpSettings().then((loaded) => {
      setSettings(loaded);
      setHosts(loaded.allowedHosts.join('\n'));
      setTrafficHosts(loaded.trafficHosts.join('\n'));
    });
  }, []);

  const attempt = async (action: () => Promise<void>, done: string) => {
    setError(null);
    setStatus(null);
    try {
      await action();
      setStatus(done);
    } catch (err) {
      setError(describeError(err));
    }
  };
  const save = (next: McpSettings, done: string) =>
    attempt(async () => {
      await saveMcpSettings(next);
      setSettings(next);
    }, done);
  const saveHosts = () => {
    const send = parseAllowedHosts(hosts);
    const read = parseAllowedHosts(trafficHosts, false);
    const problem = send.problem ?? read.problem;
    if (problem || !settings) {
      setStatus(null);
      setError(problem);
      return;
    }
    setHosts(send.hosts.join('\n'));
    setTrafficHosts(read.hosts.join('\n'));
    void save(
      { ...settings, allowedHosts: send.hosts, trafficHosts: read.hosts },
      'Hosts saved.',
    );
  };
  const copy = (text: string) =>
    attempt(() => navigator.clipboard.writeText(text), 'Copied.');

  const program = htkPath ?? 'htk';
  return (
    <SectionCard
      title="AI access (MCP)"
      description="Let AI coding tools such as Claude Code or Cursor add requests to your collections, send them and run their tests. They cannot delete anything, and secrets are hidden from them."
    >
      <div className="p-3 pt-2">
        <ToggleRow
          label="Allow AI tools"
          hint="Off by default; applies immediately"
          checked={settings?.enabled ?? false}
          onChange={(enabled) => {
            if (settings) {
              void save(
                { ...settings, enabled },
                enabled ? 'AI access is on.' : 'AI access is off.',
              );
            }
          }}
          disabled={!settings}
        />
        <Field
          label="Hosts it may call"
          hint="One per line. This computer is always allowed; leave production out."
          value={hosts}
          onChange={(value) => {
            setHosts(value);
            setError(null);
            setStatus(null);
          }}
          placeholder="staging.example.com"
          disabled={!settings}
          textarea
        />
        <ToggleRow
          label="Share captured traffic"
          hint="Lets AI tools read what your apps sent and turn it into requests"
          checked={settings?.shareTraffic ?? false}
          onChange={(shareTraffic) => {
            if (settings) {
              void save(
                { ...settings, shareTraffic },
                shareTraffic
                  ? 'Captured traffic is shared for the listed hosts.'
                  : 'Captured traffic is not shared.',
              );
            }
          }}
          disabled={!settings?.enabled}
        />
        <Field
          label="Shared traffic hosts"
          hint="One per line. AI tools never see traffic for other hosts, only for these and this computer."
          value={trafficHosts}
          onChange={(value) => {
            setTrafficHosts(value);
            setError(null);
            setStatus(null);
          }}
          placeholder="api.example.com"
          disabled={!settings?.enabled}
          textarea
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <ActionButton onClick={saveHosts} disabled={!settings}>
            Save hosts
          </ActionButton>
          <ActionButton variant="quiet" onClick={() => void copy(claudeCodeCommand(program))}>
            <Copy size={12} /> Copy Claude Code command
          </ActionButton>
          <ActionButton variant="quiet" onClick={() => void copy(mcpServersConfig(program))}>
            <Copy size={12} /> Copy config for other tools
          </ActionButton>
        </div>
        {status ? (
          <div role="status" className="mt-1.5 font-mono text-[11px] text-[var(--htk-signal)]">
            {status}
          </div>
        ) : null}
        {error ? (
          <div role="alert" className="mt-1.5 font-mono text-[11px] text-[var(--htk-danger)]">
            {error}
          </div>
        ) : null}
      </div>
    </SectionCard>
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
    'System setup: daemon control, system proxy, CA trust/export, orphan-proxy recovery',
    'Devices: remote access, QR pairing with expiry, paired device revoke',
    'Settings: appearance, desktop integration, daemon settings, team relay, AI assist',
    'Plugins: store, editor, hooks, sandboxed runner and run/view/export dialogs',
    'Share report, cookie jar, JWT, code snippets, response diff, explainer, OpenAPI, proto and HAR dialogs',
    'Encrypted team bundle export/import with WebCrypto PBKDF2 + AES-GCM and relay upload',
    'Shared capture annotations and API team comments with offline queue/conflict notices via self-hosted relay',
    'Monaco editors and structured JSON body tools',
  ];
  const next = [
    'GraphQL schema explorer/validation and gRPC request call modes',
    'API environments, secrets, history reopen, imports and runner',
    'Structured rules editor, mocks, breakpoint edit-before-continue',
    'WebSocket/SSE frames and replay with overrides',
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
              <li
                key={item}
                className="flex items-start gap-2 text-[12px] leading-5 text-[var(--htk-text-secondary)]"
              >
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
              <li
                key={item}
                className="flex items-start gap-2 text-[12px] leading-5 text-[var(--htk-text-tertiary)]"
              >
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
