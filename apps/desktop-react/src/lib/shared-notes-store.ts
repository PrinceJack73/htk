/**
 * Stateful local repository and sync coordinator for shared annotations and
 * team comments. React screens subscribe through `useSharedNotes`.
 */
import {
  TeamShareSettingsStore,
  bridgeSecrets,
  bridgeStorage,
  defaultTeamShareSettings,
  teamRelayUrlProblem,
  workspaceKeyProblem,
  type SecretsLike,
  type StorageLike,
  type TeamShareSettings,
} from './stores';
import {
  SHARED_NOTES_FILE,
  SharedIdentityStore,
  addSharedComment,
  applySyncResponse,
  buildSyncPayload,
  captureAnnotationForTarget,
  clearSharedSyncError,
  defaultIdentity,
  deleteSharedNote,
  desktopSharedNotesHttp,
  dismissSharedConflict,
  editSharedNote,
  emptySharedNotesState,
  ensureWorkspaceState,
  markSyncError,
  markSyncSuccess,
  mergeServerSnapshot,
  parseSharedNotesDocument,
  pullSharedNotes,
  relayConfigFromSettings,
  serializeSharedNotesDocument,
  syncSharedNotes,
  upsertCaptureAnnotation,
  type SharedIdentity,
  type SharedNotesHttpTransport,
  type SharedNotesRelayConfig,
  type SharedNotesState,
} from './shared-notes';

export interface SharedNotesSnapshot {
  ready: boolean;
  identity: SharedIdentity;
  settings: TeamShareSettings;
  /** True when shared notes are enabled and the relay/workspace config is valid. */
  enabled: boolean;
  workspaceKey: string;
  state: SharedNotesState;
  syncing: boolean;
  pendingCount: number;
  conflictCount: number;
  lastSyncAtUnixMs: number | null;
  lastSyncError: string | null;
}

export interface SharedNotesRepositoryOptions {
  storage?: StorageLike;
  secrets?: SecretsLike;
  settingsStore?: TeamShareSettingsStore;
  identityStore?: SharedIdentityStore;
  transport?: SharedNotesHttpTransport;
  now?: () => number;
  /** Disabled in unit tests so local mutations do not schedule timers. */
  autoSync?: boolean;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
}

function syncedSettingsProblem(settings: TeamShareSettings): string | null {
  if (!settings.sharedNotesEnabled) return null;
  if (!settings.relayUrl.trim()) return 'Relay URL is required when shared notes are enabled.';
  const relayProblem = teamRelayUrlProblem(settings.relayUrl);
  if (relayProblem) return relayProblem;
  return workspaceKeyProblem(settings.workspaceKey);
}

function newCommentId(): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `cmt_${random}`;
}

export class SharedNotesRepository {
  private readonly storage: StorageLike;
  private readonly secrets: SecretsLike;
  private readonly settingsStore: TeamShareSettingsStore;
  private readonly identityStore: SharedIdentityStore;
  private readonly transport: SharedNotesHttpTransport;
  private readonly now: () => number;
  private readonly autoSync: boolean;
  private readonly scheduleFn: (callback: () => void, delayMs: number) => unknown;
  private readonly cancelScheduleFn: (handle: unknown) => void;

  private identity: SharedIdentity = defaultIdentity();
  private settings: TeamShareSettings = { ...defaultTeamShareSettings };
  private token: string | null = null;
  private state: SharedNotesState = emptySharedNotesState();
  private ready = false;
  private syncing = false;
  private initPromise: Promise<void> | null = null;
  private pendingSyncTimer: unknown = null;
  private readonly listeners = new Set<() => void>();
  private snapshot: SharedNotesSnapshot;

  constructor(options: SharedNotesRepositoryOptions = {}) {
    this.storage = options.storage ?? bridgeStorage();
    this.secrets = options.secrets ?? bridgeSecrets();
    this.settingsStore =
      options.settingsStore ?? new TeamShareSettingsStore(this.storage, this.secrets);
    this.identityStore = options.identityStore ?? new SharedIdentityStore(this.storage);
    this.transport = options.transport ?? desktopSharedNotesHttp;
    this.now = options.now ?? (() => Date.now());
    this.autoSync = options.autoSync ?? true;
    this.scheduleFn =
      options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.cancelScheduleFn =
      options.cancelSchedule ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.snapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): SharedNotesSnapshot => this.snapshot;

  private isEnabled(settings: TeamShareSettings = this.settings): boolean {
    return settings.sharedNotesEnabled && syncedSettingsProblem(settings) === null;
  }

  private relayConfig(): SharedNotesRelayConfig {
    return relayConfigFromSettings(this.settings, this.token);
  }

  private buildSnapshot(): SharedNotesSnapshot {
    return {
      ready: this.ready,
      identity: { ...this.identity },
      settings: { ...this.settings },
      enabled: this.isEnabled(),
      workspaceKey: this.settings.workspaceKey,
      state: this.state,
      syncing: this.syncing,
      pendingCount: this.state.pending.length,
      conflictCount: Object.keys(this.state.conflicts).length,
      lastSyncAtUnixMs: this.state.lastSyncAtUnixMs,
      lastSyncError: this.state.lastSyncError,
    };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A broken UI subscriber must not stop other listeners.
      }
    }
  }

  private async persist(): Promise<void> {
    try {
      await this.storage.write(SHARED_NOTES_FILE, serializeSharedNotesDocument(this.state));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state = markSyncError(this.state, `Could not save shared notes locally: ${message}`);
    }
  }

  async init(): Promise<void> {
    if (this.ready) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      let settings = { ...defaultTeamShareSettings };
      try {
        settings = await this.settingsStore.load();
      } catch {
        // Fall back to disabled defaults.
      }
      let token: string | null = null;
      try {
        token = await this.settingsStore.readToken();
      } catch {
        token = null;
      }
      let identity: SharedIdentity;
      try {
        identity = await this.identityStore.load();
      } catch {
        identity = defaultIdentity();
      }
      let raw: string | null = null;
      try {
        raw = await this.storage.read(SHARED_NOTES_FILE);
      } catch {
        raw = null;
      }
      const parsed = parseSharedNotesDocument(raw);
      const configuredWorkspace = settings.workspaceKey.trim();
      const targetWorkspace = configuredWorkspace || parsed.workspaceKey;
      let state = targetWorkspace
        ? ensureWorkspaceState(parsed, targetWorkspace)
        : parsed;
      const workspaceChanged = targetWorkspace !== parsed.workspaceKey;
      this.settings = settings;
      this.token = token;
      this.identity = identity;
      this.state = state;
      this.ready = true;
      if (workspaceChanged && targetWorkspace) {
        await this.persist();
      }
      this.emit();
      if (this.isEnabled(settings)) {
        this.scheduleSync(0);
      }
    })();
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  /** Re-reads Settings → Team sharing after the user saves the form. */
  async reloadConfig(): Promise<void> {
    await this.init();
    let settings: TeamShareSettings;
    try {
      settings = await this.settingsStore.load();
    } catch {
      settings = { ...defaultTeamShareSettings };
    }
    let token: string | null = null;
    try {
      token = await this.settingsStore.readToken();
    } catch {
      token = null;
    }
    const workspace = settings.workspaceKey.trim();
    this.settings = settings;
    this.token = token;
    if (workspace && workspace !== this.state.workspaceKey) {
      // Keep one local cache per configured workspace: switching namespaces
      // starts from the relay's copy of the new workspace.
      this.state = emptySharedNotesState(workspace);
      await this.persist();
    }
    this.emit();
    if (this.isEnabled()) {
      this.scheduleSync(0);
    }
  }

  async setIdentityName(name: string): Promise<void> {
    await this.init();
    const identity: SharedIdentity = {
      id: this.identity.id,
      name: name.trim().replace(/\s+/g, ' ').slice(0, 128) || 'You',
    };
    if (identity.name === this.identity.name) return;
    this.identity = identity;
    try {
      await this.identityStore.save(identity);
    } catch {
      // Identity remains usable in memory for this session.
    }
    this.emit();
  }

  private async mutate(
    updater: (state: SharedNotesState, identity: SharedIdentity, now: number) => SharedNotesState,
    options: { sync?: boolean } = {},
  ): Promise<void> {
    await this.init();
    const next = updater(this.state, this.identity, this.now());
    if (next === this.state) return;
    this.state = next;
    this.emit();
    await this.persist();
    if (options.sync !== false && this.isEnabled()) {
      this.scheduleSync();
    }
  }

  async saveCaptureAnnotation(
    target: string,
    note: string,
    tags: string[],
  ): Promise<void> {
    await this.mutate((state, identity, now) =>
      upsertCaptureAnnotation(state, { target, note, tags, author: identity, nowUnixMs: now }),
    );
  }

  async addComment(target: string, text: string, id?: string): Promise<string | null> {
    const commentId = id?.trim() || newCommentId();
    const trimmed = text.trim();
    if (!trimmed) return null;
    await this.mutate((state, identity, now) =>
      addSharedComment(state, {
        id: commentId,
        target,
        note: trimmed,
        author: identity,
        nowUnixMs: now,
      }),
    );
    return commentId;
  }

  async editNote(id: string, text: string): Promise<void> {
    await this.mutate((state, identity, now) =>
      editSharedNote(state, id, text, identity, now),
    );
  }

  async deleteNote(id: string): Promise<void> {
    await this.mutate((state, identity, now) =>
      deleteSharedNote(state, id, identity, now),
    );
  }

  async dismissConflict(id: string): Promise<void> {
    await this.mutate((state) => dismissSharedConflict(state, id), { sync: false });
  }

  async dismissSyncError(): Promise<void> {
    await this.mutate((state) => clearSharedSyncError(state), { sync: false });
  }

  private scheduleSync(delayMs = 500): void {
    if (!this.autoSync || !this.isEnabled()) return;
    if (this.pendingSyncTimer !== null) return;
    this.pendingSyncTimer = this.scheduleFn(() => {
      this.pendingSyncTimer = null;
      void this.syncNow();
    }, delayMs);
  }

  cancelScheduledSync(): void {
    if (this.pendingSyncTimer === null) return;
    this.cancelScheduleFn(this.pendingSyncTimer);
    this.pendingSyncTimer = null;
  }

  /**
   * Pushes queued local edits and pulls remote changes. When there are no
   * queued edits this uses GET (pull only); otherwise POST /sync merges them
   * atomically and reports conflicts. Offline failures leave the queue intact.
   */
  async syncNow(): Promise<boolean> {
    await this.init();
    if (this.syncing) return false;
    if (!this.isEnabled()) {
      return false;
    }
    this.syncing = true;
    this.emit();
    let ok = false;
    try {
      const config = this.relayConfig();
      for (let round = 0; round < 20; round += 1) {
        const now = this.now();
        // Always read the live state so local edits made while a request is
        // in flight are preserved and pushed on the next round.
        if (this.state.pending.length > 0) {
          const payload = buildSyncPayload(this.state, this.identity);
          if (payload.items.length === 0) break;
          const before = this.state.pending.length;
          const response = await syncSharedNotes(config, payload, this.transport);
          this.state = applySyncResponse(this.state, response, now);
          if (this.state.pending.length >= before) break;
        } else {
          const snapshot = await pullSharedNotes(config, this.transport);
          this.state = mergeServerSnapshot(this.state, snapshot, now);
          if (this.state.pending.length === 0) break;
        }
      }
      this.state = markSyncSuccess(this.state, this.now());
      ok = true;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);
      this.state = markSyncError(this.state, message);
      ok = false;
    }
    this.syncing = false;
    await this.persist();
    this.emit();
    if (ok && this.state.pending.length > 0) {
      this.scheduleSync(1000);
    }
    return ok;
  }

  /** Read helper used by UI components to avoid replaying merges. */
  captureAnnotationForTarget(target: string) {
    return captureAnnotationForTarget(this.state, target);
  }
}

export const sharedNotesRepository = new SharedNotesRepository();
