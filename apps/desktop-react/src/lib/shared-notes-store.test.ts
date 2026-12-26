import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { HttpRequestParams, HttpResponseData } from '@shared/contract';
import {
  MemorySecrets,
  MemoryStorage,
  TeamShareSettingsStore,
  type TeamShareSettings,
} from './stores';
import {
  SharedNotesRepository,
} from './shared-notes-store';
import { sharedSyncStatusLabel } from './use-shared-notes';
import {
  SharedNotesSyncError,
  apiCommentTarget,
  buildSyncPayload,
  captureAnnotationForTarget,
  captureAnnotationId,
  exchangeFingerprint,
  pullSharedNotes,
  sharedCommentsForTarget,
  syncSharedNotes,
  type ServerNotesSnapshot,
  type ServerSyncResponse,
  type SharedNoteWireItem,
  type SharedNotesHttpTransport,
} from './shared-notes';

function base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function jsonResponse(status: number, value: unknown): HttpResponseData {
  return {
    status,
    headers: [{ name: 'content-type', value: 'application/json' }],
    bodyBase64: base64(JSON.stringify(value)),
    error: '',
  };
}

interface FakeRelayDocument {
  revision: number;
  updated_at_unix_ms: number;
  items: Map<string, SharedNoteWireItem>;
}

/** In-memory implementation of the relay notes endpoints for client tests. */
class FakeRelay {
  readonly documents = new Map<string, FakeRelayDocument>();
  readonly requests: HttpRequestParams[] = [];
  online = true;
  tokenRequired: string | null = 'secret';
  private clock = 10_000;

  transport: SharedNotesHttpTransport = async (
    params: HttpRequestParams,
  ): Promise<HttpResponseData> => {
    this.requests.push(params);
    if (!this.online) throw new Error('relay offline');
    const url = new URL(params.url);
    const auth = params.headers?.Authorization ?? params.headers?.authorization;
    if (this.tokenRequired && auth !== `Bearer ${this.tokenRequired}`) {
      return jsonResponse(401, { error: 'missing or invalid bearer token' });
    }
    const match = url.pathname.match(/\/v1\/workspaces\/([^/]+)\/notes(\/sync)?$/);
    if (!match) return jsonResponse(404, { error: 'not found' });
    const workspace = decodeURIComponent(match[1]);
    const sync = Boolean(match[2]);
    if (!sync && (params.method ?? 'GET').toUpperCase() === 'GET') {
      const doc = this.doc(workspace);
      return jsonResponse(200, {
        workspace,
        revision: doc.revision,
        updated_at_unix_ms: doc.updated_at_unix_ms,
        items: Array.from(doc.items.values()).sort((a, b) => a.id.localeCompare(b.id)),
      });
    }
    if (!sync) return jsonResponse(404, { error: 'not found' });
    if (!params.headers?.['Content-Type']?.includes('application/json')) {
      return jsonResponse(415, { error: 'content-type must be application/json' });
    }
    const body = JSON.parse(
      Buffer.from(params.bodyBase64 ?? '', 'base64').toString('utf8'),
    ) as { items?: SharedNoteWireItem[] };
    const doc = this.doc(workspace);
    const accepted: string[] = [];
    const conflicts: ServerSyncResponse['conflicts'] = [];
    for (const incoming of body.items ?? []) {
      if (!incoming.id || !incoming.kind || !incoming.target) {
        return jsonResponse(400, { error: 'invalid note' });
      }
      const current = doc.items.get(incoming.id);
      const incomingNormalized: SharedNoteWireItem = {
        ...incoming,
        tags: incoming.deleted ? [] : [...incoming.tags],
        note: incoming.deleted ? '' : incoming.note,
      };
      const write = () => {
        doc.revision += 1;
        doc.updated_at_unix_ms = ++this.clock;
        doc.items.set(incomingNormalized.id, {
          ...incomingNormalized,
          created_at_unix_ms:
            current?.created_at_unix_ms ?? incomingNormalized.created_at_unix_ms,
          revision: doc.revision,
        });
      };
      if (!current) {
        write();
        accepted.push(incoming.id);
      } else if (
        current.note === incomingNormalized.note &&
        current.deleted === incomingNormalized.deleted &&
        current.tags.join('\u0000') === incomingNormalized.tags.join('\u0000')
      ) {
        accepted.push(incoming.id);
      } else if ((incoming.base_revision ?? 0) === current.revision) {
        write();
        accepted.push(incoming.id);
      } else if (incoming.updated_at_unix_ms > current.updated_at_unix_ms) {
        conflicts.push({ id: incoming.id, resolution: 'local-wins', server_item: current });
        write();
        accepted.push(incoming.id);
      } else {
        conflicts.push({ id: incoming.id, resolution: 'server-wins', server_item: current });
      }
    }
    return jsonResponse(200, {
      workspace,
      revision: doc.revision,
      updated_at_unix_ms: doc.updated_at_unix_ms,
      items: Array.from(doc.items.values()).sort((a, b) => a.id.localeCompare(b.id)),
      accepted,
      conflicts,
    });
  };

  private doc(workspace: string): FakeRelayDocument {
    let doc = this.documents.get(workspace);
    if (!doc) {
      doc = { revision: 0, updated_at_unix_ms: 0, items: new Map() };
      this.documents.set(workspace, doc);
    }
    return doc;
  }
}

interface Harness {
  relay: FakeRelay;
  storage: MemoryStorage;
  secrets: MemorySecrets;
  repository: SharedNotesRepository;
  clock: { value: number };
}

function settings(overrides: Partial<TeamShareSettings> = {}): TeamShareSettings {
  return {
    enabled: false,
    relayUrl: 'https://relay.test',
    sharedNotesEnabled: true,
    workspaceKey: 'team',
    ...overrides,
  };
}

async function createHarness(
  relay: FakeRelay,
  options: {
    overrides?: Partial<TeamShareSettings>;
    token?: string | null;
    storage?: MemoryStorage;
    secrets?: MemorySecrets;
  } = {},
): Promise<Harness> {
  const storage = options.storage ?? new MemoryStorage();
  const secrets = options.secrets ?? new MemorySecrets();
  const settingsStore = new TeamShareSettingsStore(storage, secrets);
  await settingsStore.save(settings(options.overrides));
  if (options.token !== null) {
    await settingsStore.writeToken(options.token ?? 'secret');
  }
  const clock = { value: 1_000 };
  const repository = new SharedNotesRepository({
    storage,
    secrets,
    transport: relay.transport,
    autoSync: false,
    now: () => clock.value,
  });
  return { relay, storage, secrets, repository, clock };
}

const CAPTURE_TARGET = exchangeFingerprint({
  method: 'GET',
  url: 'https://api.test/users?token=secret',
});
const COMMENT_TARGET = apiCommentTarget('col_1', 'req_1');

afterEach(() => {
  // Each test builds its own relay instance; nothing global to clean up.
});

describe('SharedNotesRepository sync behaviour', () => {
  it('queues offline edits, persists them and flushes on manual sync', async () => {
    const relay = new FakeRelay();
    relay.online = false;
    const harness = await createHarness(relay);
    const repo = harness.repository;
    await repo.init();
    expect(repo.getSnapshot().ready).toBe(true);
    expect(repo.getSnapshot().enabled).toBe(true);
    await repo.setIdentityName('Alice');
    await repo.saveCaptureAnnotation(CAPTURE_TARGET, 'Retry problem', ['bug', 'flaky']);

    let snapshot = repo.getSnapshot();
    expect(snapshot.pendingCount).toBe(1);
    expect(snapshot.identity.name).toBe('Alice');
    expect(snapshot.state.records[captureAnnotationId(CAPTURE_TARGET)]).toMatchObject({
      note: 'Retry problem',
      tags: ['bug', 'flaky'],
      authorName: 'Alice',
      revision: 0,
    });
    const storedOffline = JSON.parse((await harness.storage.read('shared_notes.json'))!);
    expect(storedOffline.workspace).toBe('team');
    expect(storedOffline.pending).toEqual([captureAnnotationId(CAPTURE_TARGET)]);
    expect(JSON.stringify(snapshot)).not.toContain('secret');

    expect(await repo.syncNow()).toBe(false);
    snapshot = repo.getSnapshot();
    expect(snapshot.lastSyncError).toContain('relay offline');
    expect(snapshot.pendingCount).toBe(1);
    expect(snapshot.syncing).toBe(false);
    expect(sharedSyncStatusLabel(snapshot)).toBe('Offline · 1 pending');

    relay.online = true;
    expect(await repo.syncNow()).toBe(true);
    snapshot = repo.getSnapshot();
    expect(snapshot.pendingCount).toBe(0);
    expect(snapshot.lastSyncError).toBeNull();
    expect(snapshot.lastSyncAtUnixMs).toBe(1_000);
    expect(sharedSyncStatusLabel(snapshot)).toContain('Synced');
    expect(sharedSyncStatusLabel({ ...snapshot, enabled: false })).toBe(
      'Shared notes off',
    );
    expect(snapshot.state.revision).toBe(1);
    expect(snapshot.state.records[captureAnnotationId(CAPTURE_TARGET)].revision).toBe(1);
    expect(relay.documents.get('team')?.items.size).toBe(1);
    // Auth token is sent as a bearer header and never stored in the snapshot.
    const authHeaders = relay.requests.map((request) => request.headers?.Authorization);
    expect(authHeaders).toContain('Bearer secret');
    expect(JSON.stringify(snapshot)).not.toContain('Bearer secret');

    const storedOnline = JSON.parse((await harness.storage.read('shared_notes.json'))!);
    expect(storedOnline.pending).toEqual([]);
    expect(storedOnline.revision).toBe(1);

    // A fresh repository over the same local storage restores the synced
    // state and identity.
    const reloaded = new SharedNotesRepository({
      storage: harness.storage,
      secrets: harness.secrets,
      transport: relay.transport,
      autoSync: false,
      now: () => 2_000,
    });
    await reloaded.init();
    expect(reloaded.getSnapshot().identity.name).toBe('Alice');
    expect(
      captureAnnotationForTarget(reloaded.getSnapshot().state, CAPTURE_TARGET),
    ).toEqual({ note: 'Retry problem', tags: ['bug', 'flaky'] });
  });

  it('shares comments and annotations between two users/devices and pulls edits', async () => {
    const relay = new FakeRelay();
    const alice = await createHarness(relay);
    const bob = await createHarness(relay);
    await alice.repository.init();
    await bob.repository.init();
    await alice.repository.setIdentityName('Alice');
    await bob.repository.setIdentityName('Bob');

    alice.clock.value = 1_000;
    const commentId = await alice.repository.addComment(COMMENT_TARGET, 'First comment');
    expect(commentId).toMatch(/^cmt_/);
    await alice.repository.saveCaptureAnnotation(CAPTURE_TARGET, 'Alice annotation', ['bug']);
    alice.clock.value = 1_200;
    expect(await alice.repository.syncNow()).toBe(true);
    expect(relay.documents.get('team')?.revision).toBe(2);

    // Bob has no pending edits, so syncNow pulls with GET.
    const beforeBobSyncRequests = relay.requests.length;
    bob.clock.value = 1_300;
    expect(await bob.repository.syncNow()).toBe(true);
    expect(
      relay.requests[beforeBobSyncRequests].method,
    ).toBe('GET');
    expect(
      sharedCommentsForTarget(bob.repository.getSnapshot().state, COMMENT_TARGET)[0],
    ).toMatchObject({
      id: commentId,
      note: 'First comment',
      authorName: 'Alice',
    });
    expect(
      captureAnnotationForTarget(bob.repository.getSnapshot().state, CAPTURE_TARGET),
    ).toEqual({ note: 'Alice annotation', tags: ['bug'] });

    // Bob edits the shared comment based on revision 1; Alice pulls it.
    bob.clock.value = 1_400;
    await bob.repository.editNote(commentId!, 'Bob edited this');
    expect(await bob.repository.syncNow()).toBe(true);
    alice.clock.value = 1_500;
    expect(await alice.repository.syncNow()).toBe(true);
    expect(
      sharedCommentsForTarget(alice.repository.getSnapshot().state, COMMENT_TARGET)[0],
    ).toMatchObject({
      note: 'Bob edited this',
      authorName: 'Bob',
    });

    // Both edit the same comment from the same base revision. Bob syncs
    // first; Alice's older concurrent edit gets a server-wins conflict notice
    // and is replaced by Bob's copy.
    alice.clock.value = 1_600;
    await alice.repository.editNote(commentId!, 'Alice concurrent');
    bob.clock.value = 2_000;
    await bob.repository.editNote(commentId!, 'Bob concurrent');
    expect(await bob.repository.syncNow()).toBe(true);
    alice.clock.value = 1_700;
    expect(await alice.repository.syncNow()).toBe(true);
    const aliceSnapshot = alice.repository.getSnapshot();
    expect(aliceSnapshot.pendingCount).toBe(0);
    expect(aliceSnapshot.conflictCount).toBe(1);
    expect(
      sharedCommentsForTarget(aliceSnapshot.state, COMMENT_TARGET)[0].note,
    ).toBe('Bob concurrent');
    const conflict = aliceSnapshot.state.conflicts[commentId!];
    expect(conflict.resolution).toBe('server-wins');
    expect(conflict.message).toContain('Bob');
    expect(conflict.local?.note).toBe('Alice concurrent');

    // Dismissing the conflict is persisted.
    await alice.repository.dismissConflict(commentId!);
    expect(alice.repository.getSnapshot().conflictCount).toBe(0);
    const storedConflicts = JSON.parse(
      (await alice.storage.read('shared_notes.json'))!,
    ).conflicts;
    expect(storedConflicts).toEqual({});

    // Bob deletes the comment; Alice pulls the tombstone.
    bob.clock.value = 2_500;
    await bob.repository.deleteNote(commentId!);
    expect(await bob.repository.syncNow()).toBe(true);
    alice.clock.value = 2_600;
    expect(await alice.repository.syncNow()).toBe(true);
    expect(
      sharedCommentsForTarget(alice.repository.getSnapshot().state, COMMENT_TARGET),
    ).toEqual([]);
    expect(
      alice.repository.getSnapshot().state.records[commentId!].deleted,
    ).toBe(true);
  });

  it('handles conflict notices when the local edit wins and respects disable/workspace state', async () => {
    const relay = new FakeRelay();
    const alice = await createHarness(relay);
    const bob = await createHarness(relay);
    await alice.repository.init();
    await bob.repository.init();
    await alice.repository.setIdentityName('Alice');
    await bob.repository.setIdentityName('Bob');
    const commentId = (await alice.repository.addComment(COMMENT_TARGET, 'Base'))!;
    alice.clock.value = 1_000;
    expect(await alice.repository.syncNow()).toBe(true);
    bob.clock.value = 1_100;
    expect(await bob.repository.syncNow()).toBe(true);

    // Bob's edit is accepted first at revision 2. Alice then edits the old
    // revision 1 with a newer timestamp -> local-wins with a conflict notice.
    bob.clock.value = 1_200;
    await bob.repository.editNote(commentId, 'Bob intermediate');
    expect(await bob.repository.syncNow()).toBe(true);
    alice.clock.value = 5_000;
    await alice.repository.editNote(commentId, 'Alice newer');
    expect(await alice.repository.syncNow()).toBe(true);
    const snapshot = alice.repository.getSnapshot();
    expect(snapshot.state.records[commentId].note).toBe('Alice newer');
    expect(snapshot.state.conflicts[commentId]).toMatchObject({
      resolution: 'local-wins',
      message: "Your newer edit replaced Bob's concurrent edit.",
    });
    expect(snapshot.state.conflicts[commentId].server?.note).toBe(
      'Bob intermediate',
    );

    // Disabled shared notes never sync, and reloading a different workspace
    // resets the local cache to the new namespace.
    const disabled = await createHarness(new FakeRelay(), {
      overrides: { sharedNotesEnabled: false },
    });
    await disabled.repository.init();
    expect(disabled.repository.getSnapshot().enabled).toBe(false);
    expect(await disabled.repository.syncNow()).toBe(false);

    const settingsStore = new TeamShareSettingsStore(alice.storage, alice.secrets);
    await settingsStore.save(settings({ workspaceKey: 'other-team' }));
    await alice.repository.reloadConfig();
    const switched = alice.repository.getSnapshot();
    expect(switched.workspaceKey).toBe('other-team');
    expect(switched.state.records).toEqual({});
    expect(switched.pendingCount).toBe(0);
  });

  it('queues local edits made without automatic sync even while relay is enabled', async () => {
    const relay = new FakeRelay();
    const harness = await createHarness(relay);
    await harness.repository.init();
    await harness.repository.setIdentityName('Alice');
    await harness.repository.addComment(COMMENT_TARGET, 'Queued only');
    expect(harness.repository.getSnapshot().pendingCount).toBe(1);
    expect(relay.requests).toEqual([]);
    relay.online = true;
    expect(await harness.repository.syncNow()).toBe(true);
    expect(harness.repository.getSnapshot().pendingCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// HTTP client integration against a local Node HTTP server
// ---------------------------------------------------------------------------

async function nodeFetchTransport(params: HttpRequestParams): Promise<HttpResponseData> {
  const response = await fetch(params.url, {
    method: params.method ?? 'GET',
    headers: params.headers,
    body:
      params.bodyBase64 && params.method !== 'GET' && params.method !== 'HEAD'
        ? Buffer.from(params.bodyBase64, 'base64')
        : undefined,
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    headers: Array.from(response.headers.entries()).map(([name, value]) => ({
      name,
      value,
    })),
    bodyBase64: bytes.toString('base64'),
    error: '',
  };
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startTestServer(
  handler: (request: RecordedRequest, response: ServerResponse) => void,
): Promise<{ url: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

describe('shared notes HTTP client', () => {
  it('pulls and pushes workspace notes over HTTP with auth and JSON bodies', async () => {
    const item: SharedNoteWireItem = {
      id: 'cap_1',
      kind: 'capture-annotation',
      target: 'capture:GET api.test/users',
      note: 'Shared over HTTP',
      tags: ['bug'],
      author_id: 'user_a',
      author_name: 'Alice',
      created_at_unix_ms: 1_000,
      updated_at_unix_ms: 1_000,
      revision: 1,
      deleted: false,
    };
    const server = await startTestServer((request, response) => {
      if (request.headers.authorization !== 'Bearer test-token') {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'missing or invalid bearer token' }));
        return;
      }
      if (request.method === 'GET' && request.url === '/relay/v1/workspaces/team/notes') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            workspace: 'team',
            revision: 1,
            updated_at_unix_ms: 1_100,
            items: [item],
          } satisfies ServerNotesSnapshot),
        );
        return;
      }
      if (request.method === 'POST' && request.url === '/relay/v1/workspaces/team/notes/sync') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            workspace: 'team',
            revision: 2,
            updated_at_unix_ms: 2_000,
            items: [{ ...item, revision: 2 }],
            accepted: ['cap_1'],
            conflicts: [],
          } satisfies ServerSyncResponse),
        );
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
    });
    try {
      const config = {
        relayUrl: `${server.url}/relay/`,
        token: 'test-token',
        workspaceKey: 'team',
      };
      const snapshot = await pullSharedNotes(config, nodeFetchTransport);
      expect(snapshot).toMatchObject({
        workspace: 'team',
        revision: 1,
        items: [item],
      });
      expect(server.requests[0]).toMatchObject({
        method: 'GET',
        url: '/relay/v1/workspaces/team/notes',
      });
      expect(server.requests[0].headers.authorization).toBe('Bearer test-token');

      const local = buildSyncPayload(
        {
          version: 1,
          workspaceKey: 'team',
          revision: 1,
          records: {
            cap_1: {
              id: 'cap_1',
              kind: 'capture-annotation',
              target: 'capture:GET api.test/users',
              note: 'Shared over HTTP',
              tags: ['bug'],
              authorId: 'user_a',
              authorName: 'Alice',
              createdAtUnixMs: 1_000,
              updatedAtUnixMs: 1_000,
              revision: 0,
              deleted: false,
            },
          },
          pending: ['cap_1'],
          conflicts: {},
          lastSyncAtUnixMs: null,
          lastSyncError: null,
        },
        { id: 'user_a', name: 'Alice' },
      );
      const result = await syncSharedNotes(config, local, nodeFetchTransport);
      expect(result).toMatchObject({
        workspace: 'team',
        revision: 2,
        accepted: ['cap_1'],
        conflicts: [],
      });
      expect(server.requests[1].method).toBe('POST');
      expect(server.requests[1].headers['content-type']).toContain('application/json');
      const posted = JSON.parse(server.requests[1].body);
      expect(posted.items[0]).toMatchObject({
        id: 'cap_1',
        base_revision: 0,
        author_id: 'user_a',
        author_name: 'Alice',
      });
    } finally {
      await server.close();
    }
  });

  it('maps HTTP errors and malformed responses to readable sync errors', async () => {
    const server = await startTestServer((request, response) => {
      if (request.url?.includes('/v1/workspaces/unauthorized/')) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'missing or invalid bearer token' }));
        return;
      }
      if (request.url?.includes('/v1/workspaces/huge/')) {
        response.writeHead(413, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'too large' }));
        return;
      }
      if (request.url?.includes('/v1/workspaces/bad-request/')) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'workspace key is invalid' }));
        return;
      }
      if (request.url?.includes('/v1/workspaces/broken/')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('not json');
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
    });
    try {
      const base = { relayUrl: server.url, token: 't' };
      await expect(
        pullSharedNotes({ ...base, workspaceKey: 'unauthorized' }, nodeFetchTransport),
      ).rejects.toMatchObject({
        name: 'SharedNotesSyncError',
        status: 401,
        message: expect.stringContaining('rejected the share token'),
      });
      await expect(
        pullSharedNotes({ ...base, workspaceKey: 'huge' }, nodeFetchTransport),
      ).rejects.toMatchObject({
        status: 413,
        message: expect.stringContaining('too large'),
      });
      await expect(
        pullSharedNotes({ ...base, workspaceKey: 'bad-request' }, nodeFetchTransport),
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('workspace key is invalid'),
      });
      await expect(
        pullSharedNotes({ ...base, workspaceKey: 'broken' }, nodeFetchTransport),
      ).rejects.toBeInstanceOf(SharedNotesSyncError);
      await expect(
        pullSharedNotes({ ...base, workspaceKey: 'missing' }, nodeFetchTransport),
      ).rejects.toMatchObject({
        status: 404,
        message: expect.stringContaining('workspace notes endpoint'),
      });
      await expect(
        pullSharedNotes(
          {
            relayUrl: 'http://127.0.0.1:1',
            token: null,
            workspaceKey: 'team',
          },
          nodeFetchTransport,
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining('Could not reach the relay'),
      });
    } finally {
      await server.close();
    }
  });
});
