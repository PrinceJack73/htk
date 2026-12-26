import { describe, expect, it } from 'vitest';
import {
  MemoryStorage,
  type TeamShareSettings,
} from './stores';
import {
  SharedIdentityStore,
  addSharedComment,
  apiCommentTarget,
  applySyncResponse,
  buildSyncPayload,
  captureAnnotationForTarget,
  captureAnnotationId,
  captureRecordForTarget,
  conflictsForTarget,
  deleteSharedNote,
  dismissSharedConflict,
  editSharedNote,
  emptySharedNotesState,
  ensureWorkspaceState,
  exchangeFingerprint,
  markSyncError,
  markSyncSuccess,
  mergeServerSnapshot,
  normalizeIdentityName,
  normalizeSharedTags,
  parseIdentity,
  parseSharedNotesDocument,
  relayConfigFromSettings,
  serializeSharedNotesDocument,
  sharedCommentsForTarget,
  sharedNotesEndpointUrl,
  sharedTagsByFingerprint,
  stableHashHex,
  upsertCaptureAnnotation,
  type ServerNotesSnapshot,
  type ServerSyncResponse,
  type SharedNoteRecord,
  type SharedNoteWireItem,
  type SharedNotesState,
} from './shared-notes';

const alice = { id: 'user_a', name: 'Alice' };
const bob = { id: 'user_b', name: 'Bob' };

const target = 'capture:GET api.test/users';

function wireItem(
  record: SharedNoteRecord,
  overrides: Partial<SharedNoteWireItem> = {},
): SharedNoteWireItem {
  return {
    id: record.id,
    kind: record.kind,
    target: record.target,
    note: record.note,
    tags: [...record.tags],
    author_id: record.authorId,
    author_name: record.authorName,
    created_at_unix_ms: record.createdAtUnixMs,
    updated_at_unix_ms: record.updatedAtUnixMs,
    revision: record.revision,
    deleted: record.deleted,
    ...overrides,
  };
}

function remoteRecord(
  id: string,
  overrides: Partial<SharedNoteRecord> = {},
): SharedNoteRecord {
  return {
    id,
    kind: 'capture-annotation',
    target,
    note: 'server note',
    tags: ['bug'],
    authorId: bob.id,
    authorName: bob.name,
    createdAtUnixMs: 500,
    updatedAtUnixMs: 2_000,
    revision: 5,
    deleted: false,
    ...overrides,
  };
}

function stateWithCapture(note = 'Local note', tags = ['bug'], now = 1_000): SharedNotesState {
  return upsertCaptureAnnotation(ensureWorkspaceState(emptySharedNotesState(), 'team'), {
    target,
    note,
    tags,
    author: alice,
    nowUnixMs: now,
  });
}

describe('shared note targets and identity', () => {
  it('fingerprints exchanges by method, host and path without query/fragment secrets', () => {
    const fingerprint = exchangeFingerprint({
      method: 'get',
      url: 'https://API.Test:8443/users/1?token=super-secret#fragment',
    });
    expect(fingerprint).toBe('capture:GET api.test:8443/users/1');
    expect(fingerprint).not.toContain('super-secret');
    expect(fingerprint).not.toContain('?');
    expect(
      exchangeFingerprint({ method: 'GET', url: 'https://api.test:8443/users/1?page=2' }),
    ).toBe(fingerprint);
    expect(
      exchangeFingerprint({ method: 'GET', url: 'https://api.test:8443/users/2' }),
    ).not.toBe(fingerprint);
    expect(
      exchangeFingerprint({ method: 'POST', url: 'https://api.test:8443/users/1' }),
    ).toBe('capture:POST api.test:8443/users/1');
    expect(exchangeFingerprint({ method: 'GET', url: 'https://api.test' })).toBe(
      'capture:GET api.test/',
    );
    expect(exchangeFingerprint({ method: 'GET', url: '/relative/path?x=1#y' })).toBe(
      'capture:GET /relative/path',
    );
  });

  it('derives deterministic ids and encoded API comment targets', () => {
    expect(stableHashHex(target)).toBe(stableHashHex(target));
    expect(captureAnnotationId(target)).toMatch(/^cap_[0-9a-f]{16}$/);
    expect(captureAnnotationId(target)).not.toBe(captureAnnotationId('capture:GET api.test/other'));
    expect(apiCommentTarget('col/1', 'req 2')).toBe('api:col%2F1:req%202');
  });

  it('normalises local identities, tags and workspace switching', () => {
    expect(normalizeIdentityName('  Ada   Lovelace  ')).toBe('Ada Lovelace');
    expect(normalizeIdentityName('')).toBe('You');
    expect(parseIdentity({ id: 'bad id', name: 'Ada' })?.id).toMatch(/^user_[0-9a-f]+$/);
    expect(parseIdentity({ id: 'user_custom-1', name: 'Ada' })).toEqual({
      id: 'user_custom-1',
      name: 'Ada',
    });
    expect(parseIdentity(null)).toBeNull();
    expect(normalizeSharedTags([' Bug ', 'bug', 'auth', '', 'AUTH'])).toEqual(['Bug', 'auth']);
    const base = stateWithCapture();
    expect(ensureWorkspaceState(base, 'team')).toBe(base);
    expect(ensureWorkspaceState(base, 'other').records).toEqual({});
    expect(ensureWorkspaceState(base, 'other').workspaceKey).toBe('other');
  });

  it('persists identity locally in team_identity.json', async () => {
    const storage = new MemoryStorage();
    const store = new SharedIdentityStore(storage);
    const first = await store.load();
    expect(first.id).toMatch(/^user_[0-9a-f]+$/);
    expect(first.name).toBe('You');
    await store.save({ id: first.id, name: 'Ada' });
    const raw = JSON.parse((await storage.read('team_identity.json'))!);
    expect(raw).toEqual({ version: 1, id: first.id, name: 'Ada' });
    await expect(store.load()).resolves.toEqual({ id: first.id, name: 'Ada' });
  });
});

describe('local shared note model', () => {
  it('creates, edits and tombstones capture annotations with unsynced queue', () => {
    const created = stateWithCapture('Retries too often', ['bug', 'bug']);
    const id = captureAnnotationId(target);
    const record = created.records[id];
    expect(record).toMatchObject({
      id,
      kind: 'capture-annotation',
      target,
      note: 'Retries too often',
      tags: ['bug'],
      authorId: alice.id,
      authorName: alice.name,
      createdAtUnixMs: 1_000,
      updatedAtUnixMs: 1_000,
      revision: 0,
      deleted: false,
    });
    expect(created.pending).toEqual([id]);
    expect(captureAnnotationForTarget(created, target)).toEqual({
      note: 'Retries too often',
      tags: ['bug'],
    });
    expect(sharedTagsByFingerprint(created).get(target)).toEqual(['bug']);

    const edited = upsertCaptureAnnotation(created, {
      target,
      note: '  Updated note ',
      tags: ['auth'],
      author: bob,
      nowUnixMs: 1_000,
    });
    expect(edited.records[id]).toMatchObject({
      note: 'Updated note',
      tags: ['auth'],
      authorId: bob.id,
      authorName: 'Bob',
      createdAtUnixMs: 1_000,
      updatedAtUnixMs: 1_001,
    });
    expect(edited.pending).toEqual([id]);

    const deleted = upsertCaptureAnnotation(edited, {
      target,
      note: '   ',
      tags: [],
      author: alice,
      nowUnixMs: 1_500,
    });
    expect(deleted.records[id]).toMatchObject({
      deleted: true,
      note: '',
      tags: [],
      updatedAtUnixMs: 1_500,
    });
    expect(deleted.pending).toEqual([id]);
    expect(captureAnnotationForTarget(deleted, target)).toBeNull();
    expect(captureRecordForTarget(deleted, target)).toBeNull();
    expect(sharedTagsByFingerprint(deleted).size).toBe(0);

    const deletingAgain = upsertCaptureAnnotation(deleted, {
      target,
      note: '',
      tags: [],
      author: bob,
      nowUnixMs: 2_000,
    });
    expect(deletingAgain).toBe(deleted);
    const emptyNoRecord = upsertCaptureAnnotation(
      ensureWorkspaceState(emptySharedNotesState(), 'team'),
      { target: 'capture:GET api.test/missing', note: '', tags: [], author: alice, nowUnixMs: 1 },
    );
    expect(emptyNoRecord.pending).toEqual([]);
  });

  it('adds, edits and deletes shared API comments', () => {
    const targetKey = apiCommentTarget('col_1', 'req_1');
    let state = addSharedComment(emptySharedNotesState('team'), {
      id: 'cmt_1',
      target: targetKey,
      note: 'Check auth header',
      author: alice,
      nowUnixMs: 1_000,
    });
    expect(sharedCommentsForTarget(state, targetKey)).toHaveLength(1);
    expect(sharedCommentsForTarget(state, 'api:other')).toHaveLength(0);
    expect(state.records.cmt_1).toMatchObject({
      kind: 'api-comment',
      note: 'Check auth header',
      tags: [],
      createdAtUnixMs: 1_000,
      updatedAtUnixMs: 1_000,
      deleted: false,
    });
    expect(state.pending).toEqual(['cmt_1']);
    expect(addSharedComment(state, { id: ' cmt_1 ', target: targetKey, note: 'Check auth header', author: alice, nowUnixMs: 1_000 })).toBe(state);
    expect(addSharedComment(state, { id: 'cmt_2', target: targetKey, note: '   ', author: alice, nowUnixMs: 1 })).toBe(state);

    state = editSharedNote(state, 'cmt_1', '  Edited text ', bob, 1_001);
    expect(state.records.cmt_1).toMatchObject({
      note: 'Edited text',
      authorId: bob.id,
      authorName: 'Bob',
      createdAtUnixMs: 1_000,
      updatedAtUnixMs: 1_001,
    });
    expect(editSharedNote(state, 'cmt_1', 'Edited text', alice, 2_000)).toBe(state);
    expect(editSharedNote(state, 'cmt_1', '   ', alice, 2_000)).toBe(state);
    expect(editSharedNote(state, 'missing', 'Text', alice, 2_000)).toBe(state);

    state = deleteSharedNote(state, 'cmt_1', alice, 1_500);
    expect(state.records.cmt_1).toMatchObject({
      deleted: true,
      note: '',
      tags: [],
      updatedAtUnixMs: 1_500,
    });
    expect(sharedCommentsForTarget(state, targetKey)).toEqual([]);
    expect(editSharedNote(state, 'cmt_1', 'Resurrect', alice, 2_000)).toBe(state);
    expect(deleteSharedNote(state, 'cmt_1', alice, 2_000)).toBe(state);
  });

  it('serialises local state with pending edits and conflicts and parses it back', () => {
    let state = stateWithCapture('Persist me', ['flaky'], 1_000);
    state = markSyncSuccess(markSyncError(state, 'offline'), 2_000);
    const serialized = serializeSharedNotesDocument(state);
    const raw = JSON.parse(serialized);
    expect(raw).toMatchObject({
      format: 'htk.shared-notes',
      version: 1,
      workspace: 'team',
      pending: [captureAnnotationId(target)],
      lastSyncAtUnixMs: 2_000,
      lastSyncError: null,
    });
    const parsed = parseSharedNotesDocument(serialized);
    expect(parsed.records).toEqual(state.records);
    expect(parsed.pending).toEqual(state.pending);
    expect(parsed.workspaceKey).toBe('team');
    expect(parseSharedNotesDocument('not json')).toEqual(emptySharedNotesState());
    expect(
      parseSharedNotesDocument(JSON.stringify({ format: 'htk.shared-notes', version: 99 })),
    ).toEqual(emptySharedNotesState());
    const legacy = parseSharedNotesDocument(
      JSON.stringify({
        workspace: 'team',
        records: {
          cmt_1: {
            id: 'cmt_1',
            kind: 'api-comment',
            target: 'api:col:req',
            note: 'unsynced',
            authorId: 'u',
            authorName: 'U',
            createdAtUnixMs: 1,
            updatedAtUnixMs: 1,
            revision: 0,
            deleted: false,
          },
        },
      }),
    );
    expect(legacy.pending).toEqual(['cmt_1']);
  });

  it('builds bounded sync payloads from pending records only', () => {
    let state = stateWithCapture('Queued', ['bug'], 1_000);
    state = addSharedComment(state, {
      id: 'cmt_1',
      target: 'api:col:req',
      note: 'Second',
      author: bob,
      nowUnixMs: 1_100,
    });
    const payload = buildSyncPayload(state, alice, 1);
    expect(payload.client_id).toBe(alice.id);
    expect(payload.base_workspace_revision).toBe(0);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({
      id: captureAnnotationId(target),
      kind: 'capture-annotation',
      base_revision: 0,
      author_id: alice.id,
      author_name: 'Alice',
    });
    const all = buildSyncPayload(state, alice);
    expect(all.items.map((item) => item.id).sort()).toEqual(['cmt_1', captureAnnotationId(target)].sort());
  });
});

describe('remote merge and conflicts', () => {
  it('adopts remote records and tombstones when there are no local edits', () => {
    const id = captureAnnotationId(target);
    const snapshot: ServerNotesSnapshot = {
      workspace: 'team',
      revision: 4,
      updated_at_unix_ms: 2_000,
      items: [wireItem(remoteRecord(id))],
    };
    const merged = mergeServerSnapshot(
      ensureWorkspaceState(emptySharedNotesState(), 'team'),
      snapshot,
      3_000,
    );
    expect(merged.revision).toBe(4);
    expect(merged.revision).toBe(4);
    expect(captureAnnotationForTarget(merged, target)).toEqual({
      note: 'server note',
      tags: ['bug'],
    });
    expect(merged.records[id].authorName).toBe('Bob');
    expect(merged.records[id].updatedAtUnixMs).toBe(2_000);

    const tombstoned = mergeServerSnapshot(
      merged,
      {
        ...snapshot,
        revision: 5,
        items: [wireItem(remoteRecord(id, { deleted: true, note: '', tags: [], revision: 5 }))],
      },
      4_000,
    );
    expect(tombstoned.records[id].deleted).toBe(true);
    expect(captureAnnotationForTarget(tombstoned, target)).toBeNull();
    expect(mergeServerSnapshot(merged, { ...snapshot, workspace: 'elsewhere' }, 4_000)).toBe(merged);
  });

  it('keeps newer pending local edits and reports conflicts when the server wins', () => {
    const id = captureAnnotationId(target);
    const local = stateWithCapture('Local note', ['bug'], 2_000);
    const localNewer = mergeServerSnapshot(
      local,
      {
        workspace: 'team',
        revision: 5,
        updated_at_unix_ms: 2_000,
        items: [wireItem(remoteRecord(id, { updatedAtUnixMs: 1_000, revision: 4 }))],
      },
      2_500,
    );
    expect(localNewer.records[id].note).toBe('Local note');
    expect(localNewer.pending).toEqual([id]);
    expect(localNewer.conflicts).toEqual({});

    const localOlder = mergeServerSnapshot(
      stateWithCapture('Old local', ['bug'], 1_000),
      {
        workspace: 'team',
        revision: 6,
        updated_at_unix_ms: 2_000,
        items: [wireItem(remoteRecord(id, { note: 'Server wins', updatedAtUnixMs: 2_000, revision: 6 }))],
      },
      2_100,
    );
    expect(localOlder.records[id].note).toBe('Server wins');
    expect(localOlder.records[id].revision).toBe(6);
    expect(localOlder.pending).toEqual([]);
    expect(localOlder.conflicts[id]).toMatchObject({
      resolution: 'server-wins',
      target,
      message: "Bob's edit was kept over your conflicting edit.",
    });
    expect(localOlder.conflicts[id].local?.note).toBe('Old local');
    expect(localOlder.conflicts[id].server?.note).toBe('Server wins');
    expect(conflictsForTarget(localOlder, target)).toHaveLength(1);

    const dismissed = dismissSharedConflict(localOlder, id);
    expect(dismissed.conflicts).toEqual({});
    expect(dismissSharedConflict(dismissed, id)).toBe(dismissed);
  });

  it('clears pending when remote matches and re-queues local records missing on the relay', () => {
    const id = captureAnnotationId(target);
    const local = stateWithCapture('Same note', ['bug'], 1_000);
    const same = mergeServerSnapshot(
      local,
      {
        workspace: 'team',
        revision: 1,
        updated_at_unix_ms: 1_000,
        items: [wireItem(local.records[id], { revision: 1 })],
      },
      1_200,
    );
    expect(same.pending).toEqual([]);
    expect(same.records[id].revision).toBe(1);

    const missingAfterReset = mergeServerSnapshot(same, {
      workspace: 'team',
      revision: 0,
      updated_at_unix_ms: 0,
      items: [],
    }, 1_300);
    expect(missingAfterReset.pending).toEqual([id]);
    expect(missingAfterReset.records[id].note).toBe('Same note');
  });

  it('applies sync responses: accepted edits, local-wins and server-wins conflicts', () => {
    const captureId = captureAnnotationId(target);
    const local = stateWithCapture('First edit', ['bug'], 1_000);
    const accepted = applySyncResponse(
      local,
      {
        workspace: 'team',
        revision: 1,
        updated_at_unix_ms: 1_100,
        items: [wireItem(local.records[captureId], { revision: 1 })],
        accepted: [captureId],
        conflicts: [],
      },
      1_200,
    );
    expect(accepted.pending).toEqual([]);
    expect(accepted.records[captureId].revision).toBe(1);
    expect(accepted.revision).toBe(1);

    // local-wins: client sent a newer edit based on a stale revision.
    const commentBase = addSharedComment(emptySharedNotesState('team'), {
      id: 'cmt_1',
      target: 'api:col:req',
      note: 'Local newer',
      author: alice,
      nowUnixMs: 2_000,
    });
    const localWinsResponse: ServerSyncResponse = {
      workspace: 'team',
      revision: 3,
      updated_at_unix_ms: 2_100,
      items: [
        wireItem(commentBase.records.cmt_1, {
          revision: 3,
          updated_at_unix_ms: 2_000,
        }),
      ],
      accepted: ['cmt_1'],
      conflicts: [
        {
          id: 'cmt_1',
          resolution: 'local-wins',
          server_item: {
            ...wireItem(remoteRecord('cmt_1', {
              kind: 'api-comment',
              target: 'api:col:req',
              note: 'Server concurrent',
              tags: [],
              authorId: bob.id,
              authorName: 'Bob',
              updatedAtUnixMs: 1_500,
              revision: 2,
            })),
          },
        },
      ],
    };
    const localWon = applySyncResponse(commentBase, localWinsResponse, 2_200);
    expect(localWon.pending).toEqual([]);
    expect(localWon.records.cmt_1.note).toBe('Local newer');
    expect(localWon.records.cmt_1.revision).toBe(3);
    expect(localWon.conflicts.cmt_1).toMatchObject({
      resolution: 'local-wins',
      message: "Your newer edit replaced Bob's concurrent edit.",
    });
    expect(localWon.conflicts.cmt_1.server?.note).toBe('Server concurrent');
    expect(localWon.conflicts.cmt_1.local?.note).toBe('Local newer');

    // server-wins: client's older conflicting edit is rejected.
    const stale = addSharedComment(emptySharedNotesState('team'), {
      id: 'cmt_2',
      target: 'api:col:req',
      note: 'Local old',
      author: alice,
      nowUnixMs: 1_000,
    });
    const serverItem = wireItem(remoteRecord('cmt_2', {
      kind: 'api-comment',
      target: 'api:col:req',
      note: 'Server kept',
      tags: [],
      authorId: bob.id,
      authorName: 'Bob',
      updatedAtUnixMs: 2_000,
      revision: 4,
    }));
    const serverWon = applySyncResponse(
      stale,
      {
        workspace: 'team',
        revision: 4,
        updated_at_unix_ms: 2_000,
        items: [serverItem],
        accepted: [],
        conflicts: [{ id: 'cmt_2', resolution: 'server-wins', server_item: serverItem }],
      },
      2_100,
    );
    expect(serverWon.pending).toEqual([]);
    expect(serverWon.records.cmt_2.note).toBe('Server kept');
    expect(serverWon.conflicts.cmt_2).toMatchObject({
      resolution: 'server-wins',
      message: "Bob's edit was kept over your conflicting edit.",
    });
  });

  it('keeps a local edit made while a sync request was in flight queued', () => {
    const id = captureAnnotationId(target);
    const sent = stateWithCapture('First edit', ['bug'], 1_000);
    // Simulate the user editing again after the request was sent but before
    // the response is applied.
    const live = upsertCaptureAnnotation(sent, {
      target,
      note: 'Second edit during flight',
      tags: ['bug', 'urgent'],
      author: alice,
      nowUnixMs: 1_200,
    });
    const response: ServerSyncResponse = {
      workspace: 'team',
      revision: 7,
      updated_at_unix_ms: 1_000,
      items: [wireItem(sent.records[id], { revision: 7 })],
      accepted: [id],
      conflicts: [],
    };
    const applied = applySyncResponse(live, response, 1_300);
    expect(applied.records[id].note).toBe('Second edit during flight');
    expect(applied.records[id].tags).toEqual(['bug', 'urgent']);
    expect(applied.records[id].revision).toBe(7);
    expect(applied.pending).toEqual([id]);
    expect(applied.conflicts).toEqual({});

    const nextPayload = buildSyncPayload(applied, alice);
    expect(nextPayload.items[0].base_revision).toBe(7);
    expect(nextPayload.items[0].note).toBe('Second edit during flight');
  });

  it('reports deletion conflicts and ignores responses for another workspace', () => {
    const local = addSharedComment(emptySharedNotesState('team'), {
      id: 'cmt_1',
      target: 'api:col:req',
      note: 'Mine',
      author: alice,
      nowUnixMs: 1_000,
    });
    const tombstone = wireItem(
      remoteRecord('cmt_1', {
        kind: 'api-comment',
        target: 'api:col:req',
        note: '',
        tags: [],
        deleted: true,
        updatedAtUnixMs: 2_000,
        revision: 2,
      }),
    );
    const applied = applySyncResponse(
      local,
      {
        workspace: 'team',
        revision: 2,
        updated_at_unix_ms: 2_000,
        items: [tombstone],
        accepted: [],
        conflicts: [{ id: 'cmt_1', resolution: 'server-wins', server_item: tombstone }],
      },
      2_100,
    );
    expect(applied.records.cmt_1.deleted).toBe(true);
    expect(applied.conflicts.cmt_1.message).toBe(
      "Bob's deletion was kept over your conflicting edit.",
    );
    expect(
      applySyncResponse(local, {
        workspace: 'other',
        revision: 9,
        updated_at_unix_ms: 9,
        items: [],
        accepted: [],
        conflicts: [],
      }, 2_100),
    ).toBe(local);
  });
});

describe('relay config helpers', () => {
  it('builds workspace note URLs and validates config', () => {
    const config = relayConfigFromSettings(
      {
        enabled: false,
        relayUrl: 'https://relay.example.com/team/',
        sharedNotesEnabled: true,
        workspaceKey: 'team-a_1',
      } as TeamShareSettings,
      ' secret-token ',
    );
    expect(config).toEqual({
      relayUrl: 'https://relay.example.com/team',
      token: 'secret-token',
      workspaceKey: 'team-a_1',
    });
    expect(sharedNotesEndpointUrl(config)).toBe(
      'https://relay.example.com/team/v1/workspaces/team-a_1/notes',
    );
    expect(sharedNotesEndpointUrl(config, true)).toBe(
      'https://relay.example.com/team/v1/workspaces/team-a_1/notes/sync',
    );
    expect(() =>
      sharedNotesEndpointUrl({ ...config, workspaceKey: 'bad/key' }),
    ).toThrow(/Workspace key/);
    expect(() =>
      sharedNotesEndpointUrl({ ...config, relayUrl: 'ftp://relay.example.com' }),
    ).toThrow(/http/);
  });
});
