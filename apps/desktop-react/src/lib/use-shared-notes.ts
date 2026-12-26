import { useEffect, useSyncExternalStore } from 'react';
import { sharedNotesRepository, type SharedNotesSnapshot } from './shared-notes-store';

const RETRY_INTERVAL_MS = 15_000;

export interface SharedNotesController {
  snapshot: SharedNotesSnapshot;
  reloadConfig(): Promise<void>;
  syncNow(): Promise<boolean>;
  setIdentityName(name: string): Promise<void>;
  saveCaptureAnnotation(target: string, note: string, tags: string[]): Promise<void>;
  addComment(target: string, text: string, id?: string): Promise<string | null>;
  editNote(id: string, text: string): Promise<void>;
  deleteNote(id: string): Promise<void>;
  dismissConflict(id: string): Promise<void>;
  dismissSyncError(): Promise<void>;
}

/** Subscribe UI to the singleton shared-notes repository. */
export function useSharedNotes(): SharedNotesController {
  const snapshot = useSyncExternalStore(
    sharedNotesRepository.subscribe,
    sharedNotesRepository.getSnapshot,
    sharedNotesRepository.getSnapshot,
  );

  useEffect(() => {
    void sharedNotesRepository.init();
  }, []);

  // Retry queued offline edits while the relay is unreachable and shared
  // notes are enabled.
  useEffect(() => {
    if (!snapshot.ready || !snapshot.enabled || snapshot.pendingCount === 0) return;
    const timer = window.setInterval(() => {
      void sharedNotesRepository.syncNow();
    }, RETRY_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [snapshot.ready, snapshot.enabled, snapshot.pendingCount]);

  return {
    snapshot,
    reloadConfig: () => sharedNotesRepository.reloadConfig(),
    syncNow: () => sharedNotesRepository.syncNow(),
    setIdentityName: (name) => sharedNotesRepository.setIdentityName(name),
    saveCaptureAnnotation: (target, note, tags) =>
      sharedNotesRepository.saveCaptureAnnotation(target, note, tags),
    addComment: (target, text, id) =>
      sharedNotesRepository.addComment(target, text, id),
    editNote: (id, text) => sharedNotesRepository.editNote(id, text),
    deleteNote: (id) => sharedNotesRepository.deleteNote(id),
    dismissConflict: (id) => sharedNotesRepository.dismissConflict(id),
    dismissSyncError: () => sharedNotesRepository.dismissSyncError(),
  };
}

export function sharedSyncStatusLabel(snapshot: SharedNotesSnapshot): string {
  if (!snapshot.ready) return 'Loading shared notes…';
  if (!snapshot.enabled) return 'Shared notes off';
  if (snapshot.syncing) return 'Syncing…';
  if (snapshot.lastSyncError) {
    return snapshot.pendingCount > 0
      ? `Offline · ${snapshot.pendingCount} pending`
      : 'Sync failed';
  }
  if (snapshot.pendingCount > 0) {
    return `${snapshot.pendingCount} pending sync`;
  }
  if (snapshot.lastSyncAtUnixMs) {
    return `Synced ${new Date(snapshot.lastSyncAtUnixMs).toLocaleString()}`;
  }
  return 'Not synced yet';
}
