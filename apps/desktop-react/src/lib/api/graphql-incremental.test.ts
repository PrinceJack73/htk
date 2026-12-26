import { describe, expect, it } from 'vitest';
import {
  GRAPHQL_INCREMENTAL_ACCEPT,
  GraphqlIncrementalResponseProcessor,
  MultipartMixedParser,
  createGraphqlIncrementalMergeState,
  finishGraphqlIncrementalState,
  graphqlIncrementalEnvelope,
  interpretGraphqlIncrementalSseEvent,
  mergeGraphqlIncrementalPayload,
  normalizeIncrementalPayload,
  parseGraphqlIncrementalContentType,
  parseMultipartBoundary,
} from './graphql-incremental';
import { SseParser, parseSseStream } from './sse';
import {
  buildGraphqlSseSubscriptionRequest,
  buildGraphqlSubscriptionParams,
  interpretGraphqlSseEvent,
} from './graphql-subscription';
import {
  buildSendDocumentWithContext,
  collectionToDocument,
  findRequest,
  makeNewRequest,
  parseCollection,
  requestAutoHeaders,
} from '../api-model';

const encoder = new TextEncoder();

function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

describe('SSE parser', () => {
  it('parses chunk-split events, comments, multi-line data, CRLF and trailers', () => {
    const parser = new SseParser();
    const first = parser.push(': keepalive\r\n\r\nevent: next\r\ndata: {"data":');
    expect(first).toEqual([]);
    const second = parser.push(
      '{"tick":1}}\r\ndata: {"second":true}\r\n\r\n',
    );
    expect(second).toEqual([
      {
        event: 'next',
        data: '{"data":{"tick":1}}\n{"second":true}',
        id: '',
      },
    ]);
    const third = parser.push('id: 42\nretry: 1500\nevent: complete\ndata: [DONE]\n\n');
    expect(third).toEqual([
      { event: 'complete', data: '[DONE]', id: '42', retry: 1500 },
    ]);
    // Trailing line without newline is flushed at EOF.
    const tail = parser.push('event: next\ndata: {"last":1}');
    expect(tail).toEqual([]);
    expect(parser.finish()).toEqual([
      { event: 'next', data: '{"last":1}', id: '42' },
    ]);
  });

  it('ignores empty events and dispatches default message events', () => {
    expect(parseSseStream('data: one\n\nevent: ignored\n\ndata: two')).toEqual([
      { event: 'message', data: 'one', id: '' },
      { event: 'message', data: 'two', id: '' },
    ]);
  });
});

describe('multipart/mixed incremental parser', () => {
  it('extracts boundary parameters including quoted values and default', () => {
    expect(parseMultipartBoundary('multipart/mixed; boundary="graphql"; deferSpec=20220824')).toBe(
      'graphql',
    );
    expect(parseMultipartBoundary('multipart/mixed; boundary=---; deferSpec=20220824')).toBe('---');
    expect(parseMultipartBoundary('text/event-stream')).toBeNull();
    expect(parseGraphqlIncrementalContentType('multipart/mixed; deferSpec=20220824')).toEqual({
      mode: 'multipart',
      boundary: '-',
    });
    expect(parseGraphqlIncrementalContentType('text/event-stream; charset=utf-8')).toEqual({
      mode: 'sse',
    });
    expect(parseGraphqlIncrementalContentType('application/graphql-response+json')).toEqual({
      mode: 'json',
    });
  });

  it('parses parts across arbitrary chunk boundaries with preamble and closing marker', () => {
    const payload =
      'preamble\r\n--graphql\r\nContent-Type: application/json; charset=utf-8\r\n\r\n' +
      '{"data":{"user":{"id":"1"}},"hasNext":true}\r\n' +
      '--graphql\r\nContent-Type: application/json\r\n\r\n' +
      '{"incremental":[{"path":["user"],"data":{"name":"Ada"}}],"hasNext":false}\r\n' +
      '--graphql--\r\n';
    const parser = new MultipartMixedParser('graphql');
    const parts: { headers: Record<string, string>; body: string }[] = [];
    for (const char of payload) {
      parts.push(...parser.push(char));
    }
    parts.push(...parser.finish());
    expect(parts.map((part) => JSON.parse(part.body))).toEqual([
      { data: { user: { id: '1' } }, hasNext: true },
      { incremental: [{ path: ['user'], data: { name: 'Ada' } }], hasNext: false },
    ]);
    expect(parts[1].headers['content-type']).toBe('application/json');
    expect(parser.errors).toEqual([]);
  });

  it('handles dash boundaries and LF-only line endings', () => {
    const parser = new MultipartMixedParser('-');
    const parts = parser.push(
      '---\ncontent-type: application/json\n\n{"data":{"a":1}}\n---\ncontent-type: application/json\n\n{"incremental":[{"items":["x"],"path":["list"]}],"hasNext":true}\n-----',
    );
    expect(parts.map((part) => JSON.parse(part.body))).toEqual([
      { data: { a: 1 } },
      { incremental: [{ items: ['x'], path: ['list'] }], hasNext: true },
    ]);
    expect(parser.finish()).toEqual([]);
  });
});

describe('incremental merge semantics', () => {
  it('merges deferred object fields, nested paths, duplicates and errors', () => {
    let state = createGraphqlIncrementalMergeState();
    let merged = mergeGraphqlIncrementalPayload(state, {
      data: { user: { id: '1', profile: { name: 'Ada' } }, list: ['a'] },
      hasNext: true,
    });
    expect(merged.state.hasNext).toBe(true);
    expect(merged.state.completed).toBe(false);
    state = merged.state;

    merged = mergeGraphqlIncrementalPayload(state, {
      incremental: [
        {
          path: ['user'],
          label: 'UserDetails',
          data: { email: 'ada@example.test', profile: { bio: 'Engineer' } },
          errors: [{ message: 'partial', path: ['user', 'email'] }],
          extensions: { trace: { step: 1 } },
        },
        {
          path: ['user', 'profile'],
          data: { avatar: 'https://example.test/a.png' },
        },
      ],
      hasNext: true,
    });
    expect(merged.state.data).toEqual({
      user: {
        id: '1',
        profile: { name: 'Ada', bio: 'Engineer', avatar: 'https://example.test/a.png' },
        email: 'ada@example.test',
      },
      list: ['a'],
    });
    expect(merged.state.labels).toEqual(['UserDetails']);
    expect(merged.state.errors).toEqual([
      { message: 'partial', path: ['user', 'email'] },
    ]);
    expect(merged.state.extensions).toEqual({ trace: { step: 1 } });
    state = merged.state;

    // Duplicate deferred fields merge idempotently instead of losing data or
    // duplicating errors.
    merged = mergeGraphqlIncrementalPayload(state, {
      incremental: [
        { path: ['user'], data: { email: 'ada@example.test' } },
        { path: ['user'], data: { email: 'ada@example.test', profile: { bio: 'Engineer' } } },
      ],
      hasNext: false,
    });
    expect(merged.state.data).toEqual(state.data);
    expect(merged.state.errors).toHaveLength(1);
    expect(merged.state.patchCount).toBe(4);
    expect(merged.state.hasNext).toBe(false);
    expect(merged.state.completed).toBe(true);
    state = merged.state;

    const envelope = graphqlIncrementalEnvelope(state);
    expect(envelope).toEqual({
      data: (state.data as Record<string, unknown>),
      errors: [{ message: 'partial', path: ['user', 'email'] }],
      extensions: { trace: { step: 1 } },
    });
    expect(finishGraphqlIncrementalState(state)).toMatchObject({
      hasNext: false,
      completed: true,
    });
  });

  it('creates missing containers for out-of-order nested patches', () => {
    let merged = mergeGraphqlIncrementalPayload(createGraphqlIncrementalMergeState(), {
      data: { viewer: {} },
      hasNext: true,
    });
    // Child path arrives before its parent patch.
    merged = mergeGraphqlIncrementalPayload(merged.state, {
      incremental: [{ path: ['viewer', 'settings', 'theme'], data: {} }],
      hasNext: true,
    });
    // Wait: path ending in scalar leaf with data {} creates object container.
    merged = mergeGraphqlIncrementalPayload(merged.state, {
      incremental: [
        { path: ['viewer', 'settings'], data: { theme: { dark: true } } },
        { path: ['viewer'], data: { id: 'v1' } },
      ],
      hasNext: true,
    });
    expect(merged.state.data).toEqual({
      viewer: { settings: { theme: { dark: true } }, id: 'v1' },
    });
    expect(merged.state.patchCount).toBe(3);
  });

  it('merges @stream items sequentially and by index with out-of-order patches', () => {
    let merged = mergeGraphqlIncrementalPayload(createGraphqlIncrementalMergeState(), {
      data: { posts: [{ id: '1' }], user: {}, indexed: ['a'] },
      hasNext: true,
    });
    merged = mergeGraphqlIncrementalPayload(merged.state, {
      incremental: [
        { path: ['posts'], items: [{ id: '2' }], label: 'postsStream' },
        { path: ['posts'], items: [{ id: '3' }] },
        { path: ['user', 'tags'], items: ['t1', 't2'] },
      ],
      hasNext: true,
    });
    expect(merged.state.data).toEqual({
      posts: [{ id: '1' }, { id: '2' }, { id: '3' }],
      user: { tags: ['t1', 't2'] },
      indexed: ['a'],
    });
    expect(merged.state.labels).toEqual(['postsStream']);

    // Indexed stream patches can arrive out of order and duplicates overwrite
    // the same index idempotently.
    merged = mergeGraphqlIncrementalPayload(merged.state, {
      incremental: [
        { path: ['indexed', 2], items: ['c'] },
        { path: ['indexed', 1], items: ['b'] },
        { path: ['indexed', 2], items: ['c'] },
      ],
      hasNext: true,
    });
    expect((merged.state.data as { indexed: unknown[] }).indexed).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(merged.state.patchCount).toBe(6);
  });

  it('supports root-level patch objects and multi-patch streams', () => {
    let merged = mergeGraphqlIncrementalPayload(createGraphqlIncrementalMergeState(), {
      data: { a: 1 },
      hasNext: true,
    });
    merged = mergeGraphqlIncrementalPayload(merged.state, {
      path: ['b'],
      data: { c: 2 },
      hasNext: true,
    });
    expect(merged.state.data).toEqual({ a: 1, b: { c: 2 } });
    expect(merged.state.patchCount).toBe(1);

    merged = mergeGraphqlIncrementalPayload(merged.state, {
      incremental: [
        { path: ['list'], items: ['x'] },
        { path: ['list'], items: ['y'] },
      ],
      hasNext: false,
      errors: [{ message: 'stream error' }],
    });
    expect(merged.state.data).toEqual({
      a: 1,
      b: { c: 2 },
      list: ['x', 'y'],
    });
    expect(merged.state.errors).toEqual([{ message: 'stream error' }]);
    expect(merged.state.completed).toBe(true);
    expect(merged.state.patchCount).toBe(3);
  });

  it('normalizes payload wrappers and reports malformed payloads', () => {
    expect(normalizeIncrementalPayload({ payload: { data: { ok: true } } })).toEqual({
      data: { ok: true },
    });
    expect(normalizeIncrementalPayload('{"payload":{"data":{"ok":true}}}')).toEqual({
      data: { ok: true },
    });
    expect(normalizeIncrementalPayload('not-json')).toBeNull();
    const result = mergeGraphqlIncrementalPayload(
      createGraphqlIncrementalMergeState(),
      42,
    );
    expect(result.changed).toBe(false);
    expect(result.warnings[0]).toMatch(/not a JSON object/i);
  });
});

describe('GraphQL incremental response processor', () => {
  it('processes a multipart response chunked byte-by-byte and merges the final envelope', () => {
    const multipart =
      '\r\n---\r\nContent-Type: application/json; charset=utf-8\r\n\r\n' +
      '{"data":{"user":{"id":"1"},"items":["a"]},"hasNext":true}\r\n' +
      '---\r\nContent-Type: application/json\r\n\r\n' +
      '{"incremental":[{"path":["user"],"label":"defer","data":{"name":"Zoë"}}],"hasNext":true}\r\n' +
      '---\r\nContent-Type: application/json\r\n\r\n' +
      '{"incremental":[{"path":["items"],"items":["b"]}],"hasNext":true}\r\n' +
      '---\r\nContent-Type: application/json\r\n\r\n' +
      '{"incremental":[{"items":["c"],"path":["items"]}],"hasNext":false}\r\n' +
      '-----\r\n';
    const processor = new GraphqlIncrementalResponseProcessor(
      'multipart/mixed; boundary="-"; deferSpec=20220824',
    );
    expect(processor.transport).toBe('multipart');
    const updates = [];
    const raw = bytes(multipart);
    for (let index = 0; index < raw.length; index += 1) {
      updates.push(...processor.pushBytes(raw.subarray(index, index + 1)));
    }
    updates.push(...processor.finish());
    expect(updates.length).toBeGreaterThanOrEqual(4);
    expect(
      updates.some((update) => (update.state.data as { user?: { name?: string } }).user?.name === 'Zoë'),
    ).toBe(true);
    expect(updates[updates.length - 1].state).toMatchObject({
      hasNext: false,
      completed: true,
      patchCount: 3,
    });
    expect(graphqlIncrementalEnvelope(processor.mergeState)).toEqual({
      data: {
        user: { id: '1', name: 'Zoë' },
        items: ['a', 'b', 'c'],
      },
    });
    expect(processor.malformedEvents).toEqual([]);
  });

  it('records malformed multipart JSON parts without aborting later patches', () => {
    const processor = new GraphqlIncrementalResponseProcessor(
      'multipart/mixed; boundary=graphql',
    );
    processor.pushText(
      '--graphql\r\nContent-Type: application/json\r\n\r\n{"data":{"a":1},"hasNext":true}\r\n' +
        '--graphql\r\nContent-Type: application/json\r\n\r\n{bad json\r\n' +
        '--graphql\r\nContent-Type: application/json\r\n\r\n{"incremental":[{"path":["b"],"data":{"c":2}}],"hasNext":false}\r\n' +
        '--graphql--\r\n',
    );
    processor.finish();
    expect(processor.malformedEvents).toHaveLength(1);
    expect(processor.malformedEvents[0].error).toMatch(/Malformed multipart JSON/);
    expect(processor.mergeState.data).toEqual({ a: 1, b: { c: 2 } });
  });

  it('processes SSE incremental delivery including payload wrappers and malformed events', () => {
    const processor = new GraphqlIncrementalResponseProcessor('text/event-stream');
    const stream =
      ': keepalive\n\n' +
      'event: next\ndata: {"payload":{"data":{"user":{"id":"1"}},"hasNext":true}}\n\n' +
      'event: next\ndata: {"incremental":[{"path":["user"],"data":{"name":"Ada"}}],"hasNext":true}\n\n' +
      'event: next\ndata: {not-json\n\n' +
      'event: next\ndata: {"incremental":[{"path":["user"],"data":{"age":36}}],"hasNext":false}\n\n';
    const updates = [];
    for (let index = 0; index < stream.length; index += 3) {
      updates.push(...processor.pushText(stream.slice(index, index + 3)));
    }
    updates.push(...processor.finish());
    expect(processor.transport).toBe('sse');
    expect(processor.malformedEvents).toHaveLength(1);
    expect(processor.malformedEvents[0].error).toMatch(/Malformed GraphQL SSE/);
    expect(graphqlIncrementalEnvelope(processor.mergeState)).toEqual({
      data: { user: { id: '1', name: 'Ada', age: 36 } },
    });
    expect(updates).not.toHaveLength(0);
  });

  it('passes regular JSON GraphQL responses through unchanged', () => {
    const processor = new GraphqlIncrementalResponseProcessor(
      'application/graphql-response+json',
    );
    expect(processor.pushText('{"data":{"ping":"pong"},"errors":[{"message":"warn"}]}')).toEqual(
      [],
    );
    const updates = processor.finish();
    expect(updates).not.toHaveLength(0);
    expect(processor.transport).toBe('json');
    expect(graphqlIncrementalEnvelope(processor.mergeState)).toEqual({
      data: { ping: 'pong' },
      errors: [{ message: 'warn' }],
    });
    expect(processor.rawResponseText).toContain('"ping":"pong"');
  });

  it('reports invalid JSON response bodies as malformed', () => {
    const processor = new GraphqlIncrementalResponseProcessor('application/json');
    processor.pushText('<html>bad gateway</html>');
    processor.finish();
    expect(processor.malformedEvents[0].error).toMatch(/not valid GraphQL JSON/);
    expect(processor.rawResponseText).toBe('<html>bad gateway</html>');
  });
});

describe('GraphQL-over-SSE subscription protocol helpers', () => {
  it('interprets next/complete/error, payload wrappers, incremental events and malformed data', () => {
    expect(
      interpretGraphqlSseEvent({ event: 'next', data: '{"data":{"tick":1}}' }),
    ).toMatchObject({
      kind: 'next',
      incremental: false,
      payload: { data: { tick: 1 } },
    });
    expect(
      interpretGraphqlSseEvent({
        event: 'next',
        data: '{"payload":{"data":{"tick":2}}}',
      }),
    ).toMatchObject({ kind: 'next', payload: { data: { tick: 2 } } });
    expect(
      interpretGraphqlSseEvent({
        event: 'next',
        data: '{"incremental":[{"path":["x"],"data":{"y":1}}],"hasNext":true}',
      }),
    ).toMatchObject({ kind: 'next', incremental: true });
    expect(interpretGraphqlSseEvent({ event: 'complete', data: '' })).toEqual({
      kind: 'complete',
      payload: undefined,
    });
    expect(
      interpretGraphqlSseEvent({ event: 'error', data: '{"message":"boom"}' }),
    ).toMatchObject({ kind: 'error', error: '{"message":"boom"}' });
    expect(
      interpretGraphqlSseEvent({ event: 'next', data: '{bad' }),
    ).toMatchObject({ kind: 'malformed' });
    expect(interpretGraphqlSseEvent({ event: 'message', data: '' })).toEqual({
      kind: 'ignored',
    });
    expect(
      interpretGraphqlIncrementalSseEvent({ event: 'complete', data: '[DONE]' }).kind,
    ).toBe('complete');
  });

  it('builds POST and GET SSE subscription requests with resolved auth and variables', () => {
    const request = makeNewRequest('Ticks', {
      graphql: true,
      url: 'https://api.test/graphql?tenant=t1',
    });
    request.body.text = 'subscription Ticks($id: ID!) { tick(id: $id) }';
    request.body.operationName = 'Ticks';
    request.body.graphqlVariables = '{"id":"{{tickId}}"}';
    request.headers = [
      { key: 'X-Tenant', value: '{{tenant}}', enabled: true },
      { key: 'Authorization', value: 'Bearer {{token}}', enabled: true },
    ];
    const resolve = (value: string) =>
      value
        .replace('{{tickId}}', '7')
        .replace('{{tenant}}', 'acme')
        .replace('{{token}}', 'secret');

    const post = buildGraphqlSseSubscriptionRequest(request, resolve);
    expect(post.error).toBeNull();
    expect(post.params).toMatchObject({
      url: 'https://api.test/graphql?tenant=t1',
      method: 'POST',
      timeoutMs: 30000,
      verifyTls: true,
    });
    expect(post.params?.headers).toContainEqual({
      name: 'Accept',
      value: 'text/event-stream',
    });
    expect(post.params?.headers).toContainEqual({
      name: 'Content-Type',
      value: 'application/json',
    });
    expect(post.params?.headers).toContainEqual({
      name: 'X-Tenant',
      value: 'acme',
    });
    expect(post.params?.headers).toContainEqual({
      name: 'Authorization',
      value: 'Bearer secret',
    });
    expect(JSON.parse(post.params?.body ?? '{}')).toEqual({
      query: 'subscription Ticks($id: ID!) { tick(id: $id) }',
      variables: { id: '7' },
      operationName: 'Ticks',
    });

    const get = buildGraphqlSseSubscriptionRequest(request, resolve, null, {
      method: 'get',
    });
    const url = new URL(get.params!.url);
    expect(get.params?.method).toBe('GET');
    expect(get.params?.body).toBeUndefined();
    expect(
      get.params?.headers?.some(
        (header) => header.name.toLowerCase() === 'content-type',
      ),
    ).toBe(false);
    expect(url.searchParams.get('tenant')).toBe('t1');
    expect(url.searchParams.get('query')).toContain('subscription Ticks');
    expect(url.searchParams.get('variables')).toBe('{"id":"7"}');
    expect(url.searchParams.get('operationName')).toBe('Ticks');

    // Resolved documents (e.g. OAuth tokens acquired by the workspace) win
    // over the synchronous request model fallback.
    const resolved = {
      url: 'https://api.test/graphql',
      headers: [{ name: 'Authorization', value: 'Bearer oauth-access-token' }],
      payload: {
        query: 'subscription S { s }',
        variables: {},
        operationName: 'S',
      },
    };
    const sse = buildGraphqlSseSubscriptionRequest(request, resolve, null, {
      resolved,
    });
    expect(sse.params?.headers).toContainEqual({
      name: 'Authorization',
      value: 'Bearer oauth-access-token',
    });
    expect(JSON.parse(sse.params?.body ?? '{}').operationName).toBe('S');
    const ws = buildGraphqlSubscriptionParams(request, resolve, null, resolved);
    expect(ws.error).toBeNull();
    expect(ws.params?.url).toBe('wss://api.test/graphql');
    expect(ws.params?.headers).toContainEqual({
      name: 'Authorization',
      value: 'Bearer oauth-access-token',
    });
    expect(ws.payload?.operationName).toBe('S');
  });

  it('validates subscriptions and rejects non-subscription operations for SSE', () => {
    const request = makeNewRequest('Query', {
      graphql: true,
      url: 'https://api.test/graphql',
    });
    request.body.text = 'query Q { ping }';
    request.body.operationName = 'Q';
    expect(buildGraphqlSseSubscriptionRequest(request, (v) => v).error).toMatch(
      /not a subscription/,
    );
    request.url = 'ftp://api.test/graphql';
    request.body.text = 'subscription S { s }';
    request.body.operationName = 'S';
    expect(buildGraphqlSseSubscriptionRequest(request, (v) => v).error).toMatch(
      /Unsupported GraphQL SSE URL scheme/,
    );
  });
});

describe('GraphQL model persistence and incremental Accept wiring', () => {
  it('persists transport, SSE method and incremental flags through collection documents', () => {
    const base = parseCollection({
      id: 'col_gql',
      name: 'GraphQL',
      document: JSON.stringify({ version: 3, id: 'col_gql', name: 'GraphQL', items: [] }),
      updatedAtUnixMs: 0,
    });
    const request = makeNewRequest('Stream', {
      graphql: true,
      url: 'https://api.test/graphql',
    });
    expect(request.body.graphqlIncremental).toBe(false);
    expect(request.body.graphqlSubscriptionTransport).toBe('auto');
    expect(request.body.graphqlSseMethod).toBe('auto');
    const collection = {
      ...base,
      items: [
        {
          ...request,
          body: {
            ...request.body,
            text: 'subscription S { s }',
            operationName: 'S',
            graphqlIncremental: true,
            graphqlSubscriptionTransport: 'sse' as const,
            graphqlSseMethod: 'get' as const,
          },
        },
      ],
    };
    const document = collectionToDocument(collection);
    const parsed = JSON.parse(document.document);
    expect(parsed.items[0].body).toMatchObject({
      graphql_incremental: true,
      graphql_subscription_transport: 'sse',
      graphql_sse_method: 'get',
    });
    const reloaded = parseCollection(document);
    const restored = findRequest(reloaded, request.id)!;
    expect(restored.body.graphqlIncremental).toBe(true);
    expect(restored.body.graphqlSubscriptionTransport).toBe('sse');
    expect(restored.body.graphqlSseMethod).toBe('get');
  });

  it('switches the auto Accept header and send document to multipart incremental delivery', () => {
    const request = makeNewRequest('Deferred', {
      graphql: true,
      url: 'https://api.test/graphql',
    });
    request.body.text = '{ user { id ... @defer { name } } }';
    request.body.operationName = '';
    const normal = requestAutoHeaders(request);
    expect(normal[0]).toMatchObject({ name: 'Accept', value: '*/*' });

    const incrementalRequest = {
      ...request,
      body: { ...request.body, graphqlIncremental: true },
    };
    const incremental = requestAutoHeaders(incrementalRequest);
    expect(incremental[0]).toMatchObject({
      name: 'Accept',
      value: GRAPHQL_INCREMENTAL_ACCEPT,
    });
    const collection = parseCollection({
      id: 'col_gql',
      name: 'GraphQL',
      document: JSON.stringify({ version: 3, id: 'col_gql', name: 'GraphQL', items: [] }),
      updatedAtUnixMs: 0,
    });
    const built = buildSendDocumentWithContext(collection, {
      ...incrementalRequest,
      raw: { type: 'request' },
    });
    expect(built.document.headers).toContainEqual({
      name: 'Accept',
      value: GRAPHQL_INCREMENTAL_ACCEPT,
    });
    expect(built.document.method).toBe('POST');

    // A stale explicit JSON Accept header must not disable incremental delivery
    // when the toggle is enabled.
    const withExplicitAccept = {
      ...incrementalRequest,
      headers: [
        { key: 'Accept', value: 'application/json', enabled: true },
      ],
    };
    const overridden = buildSendDocumentWithContext(collection, withExplicitAccept);
    expect(
      (overridden.document.headers as { name: string; value: string }[]).find(
        (header) => header.name.toLowerCase() === 'accept',
      )?.value,
    ).toBe(GRAPHQL_INCREMENTAL_ACCEPT);
  });
});
