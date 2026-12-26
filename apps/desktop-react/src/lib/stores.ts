/**
 * Local application stores backed by `~/.htk/*` through `window.htk.storage`
 * (with in-memory/localStorage fallbacks for browser previews and tests).
 *
 * File names and schemas stay close to the Flutter desktop app:
 *   ui.json            { theme }
 *   cookies.json       { cookies: [...] }
 *   team_share.json    { enabled, relay_url } (token in secrets)
 *   ai_assist.json     { enabled, base_url, model } (key in secrets)
 *   proto_schemas.json { schemas: [...] }
 *   plugins.json       handled in plugins.ts
 */
import { isAccentColor, type AccentColor } from './accent';
import type {
  DesktopSettings,
  DesktopTheme,
  Header,
  ThemePreference,
} from '@shared/contract';

// ---------------------------------------------------------------------------
// Storage and secret backends
// ---------------------------------------------------------------------------

export interface StorageLike {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
}

export interface SecretsLike {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

export class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  constructor(initial?: Record<string, string>) {
    if (initial) {
      for (const [key, value] of Object.entries(initial)) this.map.set(key, value);
    }
  }
  snapshot(): Record<string, string> {
    return Object.fromEntries(this.map.entries());
  }
  async read(name: string): Promise<string | null> {
    return this.map.has(name) ? (this.map.get(name) as string) : null;
  }
  async write(name: string, text: string): Promise<void> {
    this.map.set(name, text);
  }
  async remove(name: string): Promise<void> {
    this.map.delete(name);
  }
}

export class MemorySecrets implements SecretsLike {
  private readonly map = new Map<string, string>();
  async get(name: string): Promise<string | null> {
    return this.map.has(name) ? (this.map.get(name) as string) : null;
  }
  async set(name: string, value: string): Promise<void> {
    this.map.set(name, value);
  }
  async delete(name: string): Promise<void> {
    this.map.delete(name);
  }
}

const fallbackStorage = new MemoryStorage();

/** Uses the Electron bridge storage when present, localStorage in previews. */
export function bridgeStorage(): StorageLike {
  return {
    async read(name: string): Promise<string | null> {
      const bridge = typeof window !== 'undefined' ? window.htk : undefined;
      if (bridge?.storage?.read) return bridge.storage.read(name);
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          return window.localStorage.getItem(`htk-file:${name}`);
        }
      } catch {
        // Fall through to the in-memory fallback.
      }
      return fallbackStorage.read(name);
    },
    async write(name: string, text: string): Promise<void> {
      const bridge = typeof window !== 'undefined' ? window.htk : undefined;
      if (bridge?.storage?.write) return bridge.storage.write(name, text);
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(`htk-file:${name}`, text);
          return;
        }
      } catch {
        // Fall through to the in-memory fallback.
      }
      return fallbackStorage.write(name, text);
    },
    async remove(name: string): Promise<void> {
      const bridge = typeof window !== 'undefined' ? window.htk : undefined;
      if (bridge?.storage?.remove) return bridge.storage.remove(name);
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.removeItem(`htk-file:${name}`);
          return;
        }
      } catch {
        // Fall through to the in-memory fallback.
      }
      return fallbackStorage.remove(name);
    },
  };
}

const fallbackSecrets = new MemorySecrets();

export function bridgeSecrets(): SecretsLike {
  return {
    async get(name: string): Promise<string | null> {
      const bridge = typeof window !== 'undefined' ? window.htk : undefined;
      if (bridge?.secrets?.get) return bridge.secrets.get(name);
      return fallbackSecrets.get(name);
    },
    async set(name: string, value: string): Promise<void> {
      const bridge = typeof window !== 'undefined' ? window.htk : undefined;
      if (bridge?.secrets?.set) return bridge.secrets.set(name, value);
      return fallbackSecrets.set(name, value);
    },
    async delete(name: string): Promise<void> {
      const bridge = typeof window !== 'undefined' ? window.htk : undefined;
      if (bridge?.secrets?.delete) return bridge.secrets.delete(name);
      return fallbackSecrets.delete(name);
    },
  };
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

// ---------------------------------------------------------------------------
// Generic JSON helpers
// ---------------------------------------------------------------------------

export async function readJsonFile<T>(
  storage: StorageLike,
  name: string,
  fallback: T,
): Promise<T> {
  try {
    const text = await storage.read(name);
    if (!text || !text.trim()) return fallback;
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export async function writeJsonFile(
  storage: StorageLike,
  name: string,
  value: unknown,
): Promise<void> {
  await storage.write(name, `${JSON.stringify(value, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Appearance (`~/.htk/ui.json`)
// ---------------------------------------------------------------------------

export function parseThemePreference(raw: unknown): ThemePreference {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'dark') return 'dark';
  if (value === 'light') return 'light';
  return 'system';
}

export class AppearanceStore {
  constructor(private readonly storage: StorageLike = bridgeStorage()) {}

  private async readDocument(): Promise<Record<string, unknown>> {
    try {
      const text = await this.storage.read('ui.json');
      if (!text) return {};
      const decoded = JSON.parse(text) as unknown;
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        return {};
      }
      return decoded as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  /** Returns null when `ui.json` is missing or malformed. */
  async loadOrNull(): Promise<ThemePreference | null> {
    const doc = await this.readDocument();
    const raw = doc.theme;
    if (typeof raw !== 'string') return null;
    return parseThemePreference(raw);
  }

  async load(): Promise<ThemePreference> {
    return (await this.loadOrNull()) ?? 'system';
  }

  async loadAccent(): Promise<AccentColor | null> {
    const doc = await this.readDocument();
    return isAccentColor(doc.accent) ? doc.accent : null;
  }

  async save(theme: ThemePreference): Promise<void> {
    const doc = await this.readDocument();
    await writeJsonFile(this.storage, 'ui.json', { ...doc, theme });
  }

  async saveAccent(accent: AccentColor): Promise<void> {
    const doc = await this.readDocument();
    await writeJsonFile(this.storage, 'ui.json', { ...doc, accent });
  }
}

// ---------------------------------------------------------------------------
// Desktop shell settings
// ---------------------------------------------------------------------------

export const defaultDesktopSettings: DesktopSettings = {
  theme: 'system',
  launchAtLogin: false,
  menuBarMode: false,
  closeToTray: false,
};

export async function loadDesktopSettings(): Promise<DesktopSettings> {
  const desktop = typeof window !== 'undefined' ? window.htk?.desktop : undefined;
  if (!desktop?.getSettings) return { ...defaultDesktopSettings };
  try {
    const settings = await desktop.getSettings();
    return { ...defaultDesktopSettings, ...settings };
  } catch {
    return { ...defaultDesktopSettings };
  }
}

export async function saveDesktopSettings(
  patch: Partial<DesktopSettings>,
): Promise<DesktopSettings> {
  const desktop = typeof window !== 'undefined' ? window.htk?.desktop : undefined;
  if (!desktop?.setSettings) {
    return { ...defaultDesktopSettings, ...patch };
  }
  const settings = await desktop.setSettings(patch);
  return { ...defaultDesktopSettings, ...settings };
}

export function isDesktopTheme(value: unknown): value is DesktopTheme {
  return value === 'system' || value === 'dark' || value === 'light';
}

// ---------------------------------------------------------------------------
// Daemon settings document (mirrors Flutter AppSettings / Rust AppSettings)
// ---------------------------------------------------------------------------

export interface DaemonAppSettings {
  maxSessions: number;
  maxSessionExchanges: number;
  maxFramePayloadBytes: number;
  maxExchangePayloadBytes: number;
  pauseTimeoutSecs: number;
  pauseBodyLimitBytes: number;
  h3Listen: string;
  h3Svcb: boolean;
  h3ZeroRtt: boolean;
  h3Push: boolean;
  upstreamCas: string[];
  maxBodyBytes: number;
}

export const defaultDaemonSettings: DaemonAppSettings = {
  maxSessions: 50,
  maxSessionExchanges: 20000,
  maxFramePayloadBytes: 1048576,
  maxExchangePayloadBytes: 33554432,
  pauseTimeoutSecs: 120,
  pauseBodyLimitBytes: 10 * 1024 * 1024,
  h3Listen: '127.0.0.1:8443',
  h3Svcb: true,
  h3ZeroRtt: true,
  h3Push: true,
  upstreamCas: [],
  maxBodyBytes: 1048576,
};

function intValue(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function boolValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'on' || text === 'true' || text === '1') return true;
    if (text === 'off' || text === 'false' || text === '0') return false;
  }
  return fallback;
}

export function parseDaemonSettingsJson(
  raw: unknown,
): DaemonAppSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...defaultDaemonSettings, upstreamCas: [...defaultDaemonSettings.upstreamCas] };
  }
  const map = raw as Record<string, unknown>;
  const cas = Array.isArray(map.upstream_cas)
    ? map.upstream_cas
        .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .map((item) => item.trim())
    : [];
  return {
    maxSessions: intValue(map.max_sessions, defaultDaemonSettings.maxSessions),
    maxSessionExchanges: intValue(
      map.max_session_exchanges,
      defaultDaemonSettings.maxSessionExchanges,
    ),
    maxFramePayloadBytes: intValue(
      map.max_frame_payload_bytes,
      defaultDaemonSettings.maxFramePayloadBytes,
    ),
    maxExchangePayloadBytes: intValue(
      map.max_exchange_payload_bytes,
      defaultDaemonSettings.maxExchangePayloadBytes,
    ),
    pauseTimeoutSecs: intValue(
      map.pause_timeout_secs,
      defaultDaemonSettings.pauseTimeoutSecs,
    ),
    pauseBodyLimitBytes: intValue(
      map.pause_body_limit_bytes,
      defaultDaemonSettings.pauseBodyLimitBytes,
    ),
    h3Listen:
      typeof map.h3_listen === 'string' ? map.h3_listen : defaultDaemonSettings.h3Listen,
    h3Svcb: boolValue(map.h3_svcb, defaultDaemonSettings.h3Svcb),
    h3ZeroRtt: boolValue(map.h3_0rtt, defaultDaemonSettings.h3ZeroRtt),
    h3Push: boolValue(map.h3_push, defaultDaemonSettings.h3Push),
    upstreamCas: cas,
    maxBodyBytes: intValue(map.max_body_bytes, defaultDaemonSettings.maxBodyBytes),
  };
}

export function parseDaemonSettings(
  document: string | null | undefined,
): DaemonAppSettings | null {
  if (!document || !document.trim()) return null;
  try {
    return parseDaemonSettingsJson(JSON.parse(document));
  } catch {
    return null;
  }
}

export function daemonSettingsToJson(
  settings: DaemonAppSettings,
): Record<string, unknown> {
  return {
    max_sessions: settings.maxSessions,
    max_session_exchanges: settings.maxSessionExchanges,
    max_frame_payload_bytes: settings.maxFramePayloadBytes,
    max_exchange_payload_bytes: settings.maxExchangePayloadBytes,
    pause_timeout_secs: settings.pauseTimeoutSecs,
    pause_body_limit_bytes: settings.pauseBodyLimitBytes,
    h3_listen: settings.h3Listen,
    h3_svcb: settings.h3Svcb ? 'on' : 'off',
    h3_0rtt: settings.h3ZeroRtt ? 'on' : 'off',
    h3_push: settings.h3Push ? 'on' : 'off',
    upstream_cas: [...settings.upstreamCas],
    max_body_bytes: settings.maxBodyBytes,
  };
}

export function encodeDaemonSettings(settings: DaemonAppSettings): string {
  return JSON.stringify(daemonSettingsToJson(settings), null, 2);
}

export function validateDaemonSettings(settings: DaemonAppSettings): string | null {
  if (settings.maxSessions < 0) return 'Max sessions must be 0 or more';
  if (settings.maxSessionExchanges < 0) return 'Max exchanges must be 0 or more';
  if (settings.maxFramePayloadBytes < 0) return 'Frame budget must be 0 or more';
  if (settings.maxExchangePayloadBytes < 0) return 'Exchange budget must be 0 or more';
  if (settings.pauseTimeoutSecs < 1 || settings.pauseTimeoutSecs > 3600) {
    return 'Pause timeout must be between 1 and 3600 seconds';
  }
  if (settings.maxBodyBytes < 0) return 'Body budget must be 0 or more';
  if (settings.pauseBodyLimitBytes < 0) {
    return 'Paused response buffer must be 0 or more';
  }
  const h3 = settings.h3Listen.trim();
  if (h3 && h3 !== 'off') {
    const sep = h3.lastIndexOf(':');
    const hasHost = sep > 0;
    const port = sep > 0 ? Number.parseInt(h3.slice(sep + 1), 10) : NaN;
    if (!hasHost || !Number.isFinite(port) || port < 1 || port > 65535) {
      return 'HTTP/3 listener must be host:port or off';
    }
  }
  if (settings.upstreamCas.some((path) => !path.trim())) {
    return 'Upstream CA paths must not be empty';
  }
  return null;
}

export async function loadDaemonSettings(): Promise<DaemonAppSettings> {
  const settingsApi = typeof window !== 'undefined' ? window.htk?.settings : undefined;
  if (!settingsApi?.get) return { ...defaultDaemonSettings };
  const document = await settingsApi.get();
  const parsed = parseDaemonSettings(document);
  if (!parsed) throw new Error('invalid settings JSON');
  return parsed;
}

export async function saveDaemonSettings(
  settings: DaemonAppSettings,
): Promise<DaemonAppSettings> {
  const settingsApi = typeof window !== 'undefined' ? window.htk?.settings : undefined;
  if (!settingsApi?.set) return settings;
  const saved = await settingsApi.set(encodeDaemonSettings(settings));
  const parsed = parseDaemonSettings(saved);
  return parsed ?? settings;
}

// ---------------------------------------------------------------------------
// Team sharing settings (`~/.htk/team_share.json` + secret token)
// ---------------------------------------------------------------------------

export const teamShareTokenAccount = 'team.share.token';

export interface TeamShareSettings {
  /** Enable encrypted bundle uploads to the relay. */
  enabled: boolean;
  relayUrl: string;
  /** Opt-in: share capture annotations and API team comments across users. */
  sharedNotesEnabled: boolean;
  /** Namespaced workspace collection on the relay (same key + token = same notes). */
  workspaceKey: string;
}

export const defaultTeamShareSettings: TeamShareSettings = {
  enabled: false,
  relayUrl: '',
  sharedNotesEnabled: false,
  workspaceKey: '',
};

export function normalizeTeamRelayUrl(raw: string): string {
  let value = raw.trim();
  while (value.endsWith('/')) value = value.slice(0, -1);
  return value;
}

export function normalizeWorkspaceKey(raw: string): string {
  return raw.trim();
}

export function workspaceKeyProblem(raw: string): string | null {
  const value = normalizeWorkspaceKey(raw);
  if (!value) return 'Workspace key is required for shared notes.';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    return 'Workspace key must be 1-64 characters using letters, digits, - or _.';
  }
  return null;
}

export function teamRelayUrlProblem(raw: string): string | null {
  const value = normalizeTeamRelayUrl(raw);
  if (!value) return 'Relay URL is required.';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'Relay URL must be an http(s) URL.';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'Relay URL must be an http(s) URL.';
  }
  if (!url.hostname) return 'Relay URL must be an http(s) URL.';
  if (url.search || url.hash || url.username || url.password) {
    return 'Relay URL must not contain a query, fragment or credentials.';
  }
  return null;
}

export function parseTeamShareSettings(raw: unknown): TeamShareSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...defaultTeamShareSettings };
  }
  const map = raw as Record<string, unknown>;
  const relay = typeof map.relay_url === 'string' ? map.relay_url.trim() : '';
  const workspace =
    typeof map.workspace_key === 'string' ? normalizeWorkspaceKey(map.workspace_key) : '';
  return {
    enabled: map.enabled === true,
    relayUrl: normalizeTeamRelayUrl(relay),
    sharedNotesEnabled: map.shared_notes_enabled === true,
    workspaceKey: workspace,
  };
}

export function validateTeamShareSettings(settings: TeamShareSettings): string | null {
  if (!settings.relayUrl.trim()) {
    if (settings.enabled) {
      return 'Relay URL is required when team sharing is enabled.';
    }
    if (settings.sharedNotesEnabled) {
      return 'Relay URL is required when shared notes are enabled.';
    }
    return null;
  }
  const relayProblem = teamRelayUrlProblem(settings.relayUrl);
  if (relayProblem) return relayProblem;
  if (settings.sharedNotesEnabled) {
    return workspaceKeyProblem(settings.workspaceKey);
  }
  return null;
}

export class TeamShareSettingsStore {
  constructor(
    private readonly storage: StorageLike = bridgeStorage(),
    private readonly secrets: SecretsLike = bridgeSecrets(),
  ) {}

  async load(): Promise<TeamShareSettings> {
    try {
      const text = await this.storage.read('team_share.json');
      if (!text) return { ...defaultTeamShareSettings };
      return parseTeamShareSettings(JSON.parse(text));
    } catch {
      return { ...defaultTeamShareSettings };
    }
  }

  async save(settings: TeamShareSettings): Promise<void> {
    const normalized: TeamShareSettings = {
      enabled: settings.enabled,
      relayUrl: normalizeTeamRelayUrl(settings.relayUrl),
      sharedNotesEnabled: settings.sharedNotesEnabled,
      workspaceKey: normalizeWorkspaceKey(settings.workspaceKey),
    };
    await writeJsonFile(this.storage, 'team_share.json', {
      enabled: normalized.enabled,
      relay_url: normalized.relayUrl,
      shared_notes_enabled: normalized.sharedNotesEnabled,
      workspace_key: normalized.workspaceKey,
    });
  }

  async readToken(): Promise<string | null> {
    return this.secrets.get(teamShareTokenAccount);
  }

  async writeToken(token: string): Promise<boolean> {
    try {
      await this.secrets.set(teamShareTokenAccount, token);
      return true;
    } catch {
      return false;
    }
  }

  async clearToken(): Promise<boolean> {
    try {
      await this.secrets.delete(teamShareTokenAccount);
      return true;
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// AI assist settings (`~/.htk/ai_assist.json` + secret API key)
// ---------------------------------------------------------------------------

export const aiAssistSecretAccount = 'ai.provider.apiKey';

export interface AiAssistSettings {
  enabled: boolean;
  baseUrl: string;
  model: string;
}

export const defaultAiAssistSettings: AiAssistSettings = {
  enabled: false,
  baseUrl: 'https://api.openai.com/v1',
  model: '',
};

export function parseAiAssistSettings(raw: unknown): AiAssistSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...defaultAiAssistSettings };
  }
  const map = raw as Record<string, unknown>;
  return {
    enabled: map.enabled === true,
    baseUrl:
      typeof map.base_url === 'string'
        ? map.base_url.trim()
        : defaultAiAssistSettings.baseUrl,
    model: typeof map.model === 'string' ? map.model.trim() : '',
  };
}

export function validateAiAssistSettings(settings: AiAssistSettings): string | null {
  if (!settings.enabled) return null;
  try {
    const url = new URL(settings.baseUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'Base URL must be an http(s) URL.';
    }
    if (!url.hostname) return 'Base URL must be an http(s) URL.';
  } catch {
    return 'Base URL must be an http(s) URL.';
  }
  if (!settings.model.trim()) return 'Model is required when AI assist is on.';
  return null;
}

export function aiAssistEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (base.endsWith('/chat/completions')) return base;
  return `${base}/chat/completions`;
}

export function buildAiAssistPrompt(promptText: string): string {
  const limit = 6000;
  if (promptText.length <= limit) return promptText;
  return `${promptText.slice(0, limit)}\n… truncated for the model request.`;
}

export class AiAssistSettingsStore {
  constructor(
    private readonly storage: StorageLike = bridgeStorage(),
    private readonly secrets: SecretsLike = bridgeSecrets(),
  ) {}

  async load(): Promise<AiAssistSettings> {
    try {
      const text = await this.storage.read('ai_assist.json');
      if (!text) return { ...defaultAiAssistSettings };
      return parseAiAssistSettings(JSON.parse(text));
    } catch {
      return { ...defaultAiAssistSettings };
    }
  }

  async save(settings: AiAssistSettings): Promise<void> {
    const normalized: AiAssistSettings = {
      enabled: settings.enabled,
      baseUrl: settings.baseUrl.trim(),
      model: settings.model.trim(),
    };
    await writeJsonFile(this.storage, 'ai_assist.json', {
      enabled: normalized.enabled,
      base_url: normalized.baseUrl,
      model: normalized.model,
    });
  }

  async readKey(): Promise<string | null> {
    return this.secrets.get(aiAssistSecretAccount);
  }

  async writeKey(key: string): Promise<boolean> {
    try {
      await this.secrets.set(aiAssistSecretAccount, key);
      return true;
    } catch {
      return false;
    }
  }

  async clearKey(): Promise<boolean> {
    try {
      await this.secrets.delete(aiAssistSecretAccount);
      return true;
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Cookie jar (`~/.htk/cookies.json`)
// ---------------------------------------------------------------------------

export interface SessionCookie {
  name: string;
  value: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  domain: string;
  path: string;
  expires: Date | null;
  maxAge: number | null;
}

export interface JarCookie {
  host: string;
  name: string;
  value: string;
  path: string;
  domain: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  expires: Date | null;
}

function bareHost(value: string): string {
  let host = value.trim().toLowerCase();
  if (host.startsWith('[')) return host;
  const colon = host.indexOf(':');
  if (colon >= 0) host = host.slice(0, colon);
  return host.startsWith('.') ? host.slice(1) : host;
}

export function jarCookieEffectiveDomain(cookie: JarCookie): string {
  return (cookie.domain.trim() || cookie.host).trim().toLowerCase();
}

export function jarCookieKey(cookie: JarCookie): string {
  return [
    bareHost(cookie.host),
    bareHost(jarCookieEffectiveDomain(cookie)),
    cookie.path.trim() || '/',
    cookie.name,
  ].join('\u0000');
}

export function jarCookieMatchesHost(cookie: JarCookie, targetHost: string): boolean {
  const target = bareHost(targetHost);
  if (!target) return false;
  if (!cookie.domain.trim()) return target === bareHost(cookie.host);
  const domainHost = bareHost(cookie.domain);
  if (!domainHost) return false;
  return target === domainHost || target.endsWith(`.${domainHost}`);
}

export function jarCookieIsExpired(cookie: JarCookie, now: Date = new Date()): boolean {
  return cookie.expires !== null && cookie.expires.getTime() <= now.getTime();
}

export function parseCookieExpiry(raw: unknown): Date | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return null;
    return new Date(raw);
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) {
      const epoch = Number.parseInt(text, 10);
      return epoch > 0 ? new Date(epoch) : null;
    }
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

export function jarCookieToJson(cookie: JarCookie): Record<string, unknown> {
  return {
    host: cookie.host,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    domain: cookie.domain,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    expires: cookie.expires ? cookie.expires.toISOString() : null,
  };
}

export function jarCookieFromJson(raw: unknown): JarCookie {
  const map =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const text = (value: unknown, fallback = '') =>
    value === null || value === undefined ? fallback : typeof value === 'string' ? value : String(value);
  return {
    host: text(map.host),
    name: text(map.name),
    value: text(map.value),
    path: text(map.path, '/'),
    domain: text(map.domain),
    secure: map.secure === true,
    httpOnly: map.httpOnly === true || map.http_only === true,
    sameSite: text(map.sameSite ?? map.same_site),
    expires: parseCookieExpiry(map.expires),
  };
}

export function requestCookiesFromHeader(header: string | null | undefined): SessionCookie[] {
  if (!header || !header.trim()) return [];
  const result: SessionCookie[] = [];
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=');
    if (equals < 0) continue;
    result.push({
      name: pair.slice(0, equals).trim(),
      value: pair.slice(equals + 1).trim(),
      secure: false,
      httpOnly: false,
      sameSite: '',
      domain: '',
      path: '',
      expires: null,
      maxAge: null,
    });
  }
  return result;
}

export function requestCookiesFromHeaders(headers: Header[] | Record<string, string>): SessionCookie[] {
  const header = headerFromInput(headers, 'cookie');
  return requestCookiesFromHeader(header);
}

export function responseCookieFromSetCookieHeader(header: string): SessionCookie | null {
  if (!header || !header.trim()) return null;
  const parts = header.split(';');
  const first = parts[0];
  const equals = first.indexOf('=');
  if (equals < 0) return null;
  let secure = false;
  let httpOnly = false;
  let sameSite = '';
  let domain = '';
  let path = '';
  let expires: Date | null = null;
  let maxAge: number | null = null;
  for (const attribute of parts.slice(1)) {
    const trimmed = attribute.trim();
    const index = trimmed.indexOf('=');
    const name = (index < 0 ? trimmed : trimmed.slice(0, index)).trim().toLowerCase();
    const value = index < 0 ? '' : trimmed.slice(index + 1).trim();
    switch (name) {
      case 'secure':
        secure = true;
        break;
      case 'httponly':
        httpOnly = true;
        break;
      case 'samesite':
        sameSite = value;
        break;
      case 'domain':
        domain = value;
        break;
      case 'path':
        path = value;
        break;
      case 'max-age': {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed)) maxAge = parsed;
        break;
      }
      case 'expires': {
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) expires = parsed;
        break;
      }
    }
  }
  return {
    name: first.slice(0, equals).trim(),
    value: first.slice(equals + 1).trim(),
    secure,
    httpOnly,
    sameSite,
    domain,
    path,
    expires,
    maxAge,
  };
}

export function headerFromInput(
  headers: Header[] | Record<string, string> | undefined | null,
  name: string,
): string | null {
  if (!headers) return null;
  const lower = name.toLowerCase();
  if (Array.isArray(headers)) {
    const matches = headers.filter((header) => header.name.toLowerCase() === lower);
    return matches.length ? matches.map((header) => header.value).join('\n') : null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

export function jarCookiesFromRequestHeaders(
  host: string,
  headers: Header[] | Record<string, string>,
): JarCookie[] {
  return requestCookiesFromHeaders(headers)
    .filter((cookie) => cookie.name)
    .map((cookie) => ({
      host,
      name: cookie.name,
      value: cookie.value,
      path: '/',
      domain: '',
      secure: false,
      httpOnly: false,
      sameSite: '',
      expires: null,
    }));
}

export function jarCookiesFromResponseHeaders(
  host: string,
  headers: Header[] | Record<string, string>,
  now: Date = new Date(),
): JarCookie[] {
  let values: string[] = [];
  if (Array.isArray(headers)) {
    values = headers
      .filter((header) => header.name.toLowerCase() === 'set-cookie')
      .map((header) => header.value);
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === 'set-cookie') values.push(...value.split('\n'));
    }
  }
  const result: JarCookie[] = [];
  for (const value of values) {
    const cookie = responseCookieFromSetCookieHeader(value);
    if (!cookie || !cookie.name) continue;
    result.push({
      host,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path.trim() || '/',
      domain: cookie.domain,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite,
      expires:
        cookie.expires ??
        (cookie.maxAge !== null
          ? new Date(now.getTime() + cookie.maxAge * 1000)
          : null),
    });
  }
  return result;
}

export function activeJarCookies(
  cookies: Iterable<JarCookie>,
  host: string,
  now: Date = new Date(),
): JarCookie[] {
  return Array.from(cookies)
    .filter((cookie) => jarCookieMatchesHost(cookie, host) && !jarCookieIsExpired(cookie, now))
    .sort((a, b) => {
      const byPath = b.path.length - a.path.length;
      return byPath !== 0 ? byPath : a.name.localeCompare(b.name);
    });
}

export function cookieHeaderValue(cookies: Iterable<JarCookie>): string {
  return Array.from(cookies)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

export function withJarCookieHeader(
  headers: Record<string, string>,
  host: string,
  cookies: Iterable<JarCookie>,
  now: Date = new Date(),
): Record<string, string> {
  if (Object.keys(headers).some((name) => name.toLowerCase() === 'cookie')) {
    return headers;
  }
  const value = cookieHeaderValue(activeJarCookies(cookies, host, now));
  if (!value) return headers;
  return { ...headers, Cookie: value };
}

export function upsertJarCookies(
  existing: Iterable<JarCookie>,
  additions: Iterable<JarCookie>,
): JarCookie[] {
  const byKey = new Map<string, JarCookie>();
  for (const cookie of existing) byKey.set(jarCookieKey(cookie), cookie);
  for (const cookie of additions) byKey.set(jarCookieKey(cookie), cookie);
  return Array.from(byKey.values()).sort((a, b) => {
    const byHost = a.host.toLowerCase().localeCompare(b.host.toLowerCase());
    return byHost !== 0 ? byHost : a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
}

export class CookieJarStore {
  constructor(private readonly storage: StorageLike = bridgeStorage()) {}

  async load(): Promise<JarCookie[]> {
    try {
      const text = await this.storage.read('cookies.json');
      if (!text) return [];
      const decoded = JSON.parse(text) as unknown;
      const rows = Array.isArray(decoded)
        ? decoded
        : decoded && typeof decoded === 'object'
          ? (decoded as Record<string, unknown>).cookies
          : null;
      if (!Array.isArray(rows)) return [];
      return rows
        .map(jarCookieFromJson)
        .filter((cookie) => cookie.name.length > 0);
    } catch {
      return [];
    }
  }

  async save(cookies: JarCookie[]): Promise<void> {
    await writeJsonFile(this.storage, 'cookies.json', {
      cookies: cookies.map(jarCookieToJson),
    });
  }
}

// ---------------------------------------------------------------------------
// Saved proto schemas (`~/.htk/proto_schemas.json`)
// ---------------------------------------------------------------------------

export interface SavedProtoSchema {
  id: string;
  name: string;
  source: string;
  updatedAtUnixMs: number;
}

export class ProtoSchemaStore {
  constructor(private readonly storage: StorageLike = bridgeStorage()) {}

  async load(): Promise<SavedProtoSchema[]> {
    try {
      const text = await this.storage.read('proto_schemas.json');
      if (!text) return [];
      const decoded = JSON.parse(text) as unknown;
      const rows =
        decoded && typeof decoded === 'object' && !Array.isArray(decoded)
          ? (decoded as Record<string, unknown>).schemas
          : null;
      if (!Array.isArray(rows)) return [];
      return rows
        .map((row) => {
          const map =
            row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
          const name = typeof map.name === 'string' ? map.name : '';
          const source = typeof map.source === 'string' ? map.source : '';
          if (!name || !source) return null;
          return {
            id: typeof map.id === 'string' && map.id ? map.id : name,
            name,
            source,
            updatedAtUnixMs:
              typeof map.updatedAtUnixMs === 'number' ? map.updatedAtUnixMs : Date.now(),
          } satisfies SavedProtoSchema;
        })
        .filter((row): row is SavedProtoSchema => row !== null);
    } catch {
      return [];
    }
  }

  async save(name: string, source: string): Promise<SavedProtoSchema[]> {
    const existing = await this.load();
    const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'schema';
    const next = [
      ...existing.filter((item) => item.id !== id),
      { id, name: name.trim(), source, updatedAtUnixMs: Date.now() },
    ].sort((a, b) => a.name.localeCompare(b.name));
    await writeJsonFile(this.storage, 'proto_schemas.json', { schemas: next });
    return next;
  }

  async remove(id: string): Promise<SavedProtoSchema[]> {
    const existing = await this.load();
    const slug = id.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-') || id;
    const next = existing.filter(
      (item) => item.id !== id && item.id !== slug && item.name !== id,
    );
    await writeJsonFile(this.storage, 'proto_schemas.json', { schemas: next });
    return next;
  }
}
