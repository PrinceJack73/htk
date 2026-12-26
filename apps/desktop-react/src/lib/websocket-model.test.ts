import { describe, expect, it } from 'vitest';
import {
  addRequestToCollection,
  collectionToDocument,
  findRequest,
  makeNewRequest,
  parseCollection,
  resolveRequestStrings,
  updateRequest,
  validateRequestForSend,
} from './api-model';
import {
  buildWebSocketConnectParams,
  formatWebSocketEventForCopy,
  makeWebSocketMessage,
  parseWebSocketSubprotocols,
  validateWebSocketUrl,
  webSocketEventPreview,
  webSocketMessageSummary,
  webSocketRouteLabel,
} from './api/websocket';
import {
  encodePostmanCollection,
  exportPostmanCollection,
  importPostmanCollection,
} from './api/importers/postman';
import {
  encodeRequestlyCollection,
  importRequestly,
} from './api/importers/requestly';

function collectionWithWebSocket() {
  const base = parseCollection({
    id: 'col_ws',
    name: 'WS collection',
    document: JSON.stringify({ version: 3, id: 'col_ws', name: 'WS collection', items: [] }),
    updatedAtUnixMs: 0,
  });
  const { collection, request } = addRequestToCollection(
    base,
    'Echo socket',
    false,
    null,
    false,
    true,
  );
  const message = makeWebSocketMessage('Subscribe', 'text', '{{topic}}');
  const updated = updateRequest(collection, request.id, (current) => ({
    ...current,
    url: 'wss://{{host}}/socket',
    headers: [{ key: 'Authorization', value: 'Bearer {{token}}', enabled: true }],
    body: {
      ...current.body,
      text: '{"hello":"world"}',
      websocketSubprotocols: 'chat, json',
      websocketMessages: [message],
    },
  }));
  return { collection: updated, requestId: request.id, message };
}

describe('WebSocket request model', () => {
  it('creates a WebSocket request, persists fields and round-trips unknown raw fields', () => {
    const fresh = makeNewRequest('Socket', { websocket: true });
    expect(fresh.body.mode).toBe('websocket');
    expect(fresh.body.websocketSubprotocols).toBe('');
    expect(fresh.body.websocketMessages).toEqual([]);
    expect(validateRequestForSend(fresh)).toMatch(/WebSocket request workspace/i);

    const { collection, requestId } = collectionWithWebSocket();
    const request = findRequest(collection, requestId)!;
    expect(request.body.mode).toBe('websocket');
    expect(request.body.text).toBe('{"hello":"world"}');
    expect(request.body.websocketSubprotocols).toBe('chat, json');
    expect(request.body.websocketMessages).toHaveLength(1);
    expect(request.body.websocketMessages[0]).toMatchObject({
      name: 'Subscribe',
      kind: 'text',
      payload: '{{topic}}',
    });

    const document = collectionToDocument(collection);
    const parsed = JSON.parse(document.document);
    expect(parsed.items[0].body.mode).toBe('websocket');
    expect(parsed.items[0].body.websocket_subprotocols).toBe('chat, json');
    expect(parsed.items[0].body.websocket_messages[0]).toMatchObject({
      name: 'Subscribe',
      kind: 'text',
      payload: '{{topic}}',
    });
    const reloaded = parseCollection(document);
    const reloadedRequest = findRequest(reloaded, requestId)!;
    expect(reloadedRequest.body.websocketSubprotocols).toBe('chat, json');
    expect(reloadedRequest.body.websocketMessages).toEqual(
      request.body.websocketMessages,
    );
    expect(reloadedRequest.body.text).toBe('{"hello":"world"}');
  });

  it('parses legacy shorthand message arrays and array subprotocols', () => {
    const collection = parseCollection({
      id: 'col_legacy_ws',
      name: 'WS',
      document: JSON.stringify({
        version: 3,
        items: [
          {
            type: 'request',
            id: 'r1',
            name: 'Socket',
            url: 'ws://localhost:8080/ws',
            body: {
              mode: 'websocket',
              websocket_subprotocols: ['chat', 'json'],
              websocket_messages: ['plain text message'],
            },
          },
        ],
      }),
      updatedAtUnixMs: 0,
    });
    const request = findRequest(collection, 'r1')!;
    expect(request.body.websocketSubprotocols).toBe('chat, json');
    expect(request.body.websocketMessages).toHaveLength(1);
    expect(request.body.websocketMessages[0]).toMatchObject({
      kind: 'text',
      payload: 'plain text message',
    });
  });

  it('resolves variables in WebSocket fields', () => {
    const { collection, requestId } = collectionWithWebSocket();
    const request = findRequest(collection, requestId)!;
    const resolved = resolveRequestStrings(request, (value) =>
      value
        .replace('{{host}}', 'echo.test')
        .replace('{{token}}', 'secret')
        .replace('{{topic}}', 'ticker'),
    );
    expect(resolved.url).toBe('wss://echo.test/socket');
    expect(resolved.headers[0].value).toBe('Bearer secret');
    expect(resolved.body.websocketSubprotocols).toBe('chat, json');
    expect(resolved.body.websocketMessages[0].payload).toBe('ticker');
  });
});

describe('WebSocket helpers', () => {
  it('parses and validates subprotocols and URLs', () => {
    expect(parseWebSocketSubprotocols('chat, json\nchat\n\n  binary ')).toEqual([
      'chat',
      'json',
      'binary',
    ]);
    expect(validateWebSocketUrl('ws://localhost:8080/socket')).toBeNull();
    expect(validateWebSocketUrl('wss://echo.test/socket?x=1')).toBeNull();
    expect(validateWebSocketUrl('')).toMatch(/enter/i);
    expect(validateWebSocketUrl('https://echo.test')).toMatch(/scheme/i);
    expect(validateWebSocketUrl('nope')).toMatch(/invalid/i);
  });

  it('builds resolved connect params with enabled headers only', () => {
    const { collection, requestId } = collectionWithWebSocket();
    let request = findRequest(collection, requestId)!;
    request = {
      ...request,
      url: 'ws://{{host}}/socket',
      headers: [
        ...request.headers,
        { key: 'X-Off', value: 'no', enabled: false },
        { key: 'Origin', value: 'https://{{host}}', enabled: true },
      ],
      body: {
        ...request.body,
        websocketSubprotocols: '{{proto}}, chat',
      },
    };
    const built = buildWebSocketConnectParams(request, (value) =>
      value
        .replace('{{host}}', 'echo.test')
        .replace('{{token}}', 'tok')
        .replace('{{proto}}', 'json'),
    );
    expect(built.error).toBeNull();
    expect(built.params).toMatchObject({
      url: 'ws://echo.test/socket',
      subprotocols: ['json', 'chat'],
      timeoutMs: request.settings.timeoutMs,
      verifyTls: true,
      headers: [
        { name: 'Authorization', value: 'Bearer tok' },
        { name: 'Origin', value: 'https://echo.test' },
      ],
    });

    const bad = buildWebSocketConnectParams(
      { ...request, body: { ...request.body, websocketSubprotocols: 'bad protocol' } },
      (value) => value,
    );
    expect(bad.params).toBeNull();
    expect(bad.error).toMatch(/invalid websocket subprotocol/i);
  });

  it('labels daemon-proxy and direct WebSocket routes', () => {
    expect(
      webSocketRouteLabel({
        route: 'proxy',
        proxyHost: '127.0.0.1',
        proxyPort: 8081,
      }),
    ).toBe('daemon proxy 127.0.0.1:8081');
    expect(
      webSocketRouteLabel({
        route: 'direct',
        fallbackReason: 'Daemon is stopped; connected directly without capture.',
      }),
    ).toBe('direct');
  });

  it('formats transcript events and saved message summaries', () => {
    const event = formatWebSocketEventForCopy({
      connectionId: 'c1',
      kind: 'message',
      timestampMs: Date.UTC(2026, 0, 1, 0, 0, 0),
      direction: 'in',
      opcode: 1,
      text: 'hello',
    });
    expect(event).toContain('[2026-01-01T00:00:00.000Z] ← text hello');
    expect(
      webSocketEventPreview({
        connectionId: 'c1',
        kind: 'close',
        timestampMs: 0,
        code: 1000,
        reason: 'bye',
      }),
    ).toBe('Closed (1000): bye');
    expect(
      webSocketMessageSummary({
        id: 'm1',
        name: 'Test',
        kind: 'text',
        payload: 'line one\nline two',
      }),
    ).toBe('line one line two');
  });
});

describe('Postman WebSocket import/export', () => {
  it('imports a ws/wss request with query params, headers, subprotocol and body', () => {
    const imported = importPostmanCollection(
      JSON.stringify({
        info: { name: 'WS', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        item: [
          {
            name: 'Realtime',
            request: {
              method: 'GET',
              header: [
                { key: 'X-Auth', value: '1' },
                { key: 'Sec-WebSocket-Protocol', value: 'chat, json' },
              ],
              url: {
                raw: 'wss://echo.test/socket?token=abc',
                protocol: 'wss',
                host: ['echo', 'test'],
                path: ['socket'],
                query: [{ key: 'token', value: 'abc' }],
              },
              body: { mode: 'raw', raw: '{"subscribe":"ticker"}' },
            },
          },
        ],
      }),
    );
    const request = imported.collection.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.body.mode).toBe('websocket');
    expect(request.url).toBe('wss://echo.test/socket?token=abc');
    expect(request.params).toEqual([]);
    expect(request.headers.some((header) => header.key === 'Sec-WebSocket-Protocol')).toBe(false);
    expect(request.headers.find((header) => header.key === 'X-Auth')?.value).toBe('1');
    expect(request.body.websocketSubprotocols).toBe('chat, json');
    expect(request.body.text).toBe('{"subscribe":"ticker"}');
  });

  it('exports and reimports URL, body, headers, subprotocols and saved messages', () => {
    const { collection } = collectionWithWebSocket();
    const exported = exportPostmanCollection(collection);
    const request = (exported.item as any[])[0].request as Record<string, any>;
    expect(request.url.raw).toBe('wss://{{host}}/socket');
    expect(request.url.protocol).toBe('wss');
    expect(request.body).toMatchObject({ mode: 'raw', raw: '{"hello":"world"}' });
    expect(request._htk_websocket).toMatchObject({
      subprotocols: 'chat, json',
      messages: [
        { name: 'Subscribe', kind: 'text', payload: '{{topic}}' },
      ],
    });
    expect(
      (request.header as { key: string; value: string }[]).some(
        (header) =>
          header.key === 'Sec-WebSocket-Protocol' && header.value === 'chat, json',
      ),
    ).toBe(true);
    const encoded = encodePostmanCollection(collection);
    const reimported = importPostmanCollection(encoded);
    const ws = reimported.collection.items[0];
    if (ws.kind !== 'request') throw new Error('expected request');
    expect(ws.body.mode).toBe('websocket');
    expect(ws.url).toBe('wss://{{host}}/socket');
    expect(ws.body.text).toBe('{"hello":"world"}');
    expect(ws.body.websocketSubprotocols).toBe('chat, json');
    expect(ws.body.websocketMessages[0]).toMatchObject({
      name: 'Subscribe',
      kind: 'text',
      payload: '{{topic}}',
    });
  });
});

describe('Requestly WebSocket import/export', () => {
  it('imports a websocket request with URL, query params, headers, subprotocol, body and messages', () => {
    const imported = importRequestly(
      JSON.stringify({
        meta: { version: '1.1.0' },
        records: [
          { id: 'c1', type: 'collection', name: 'Realtime API' },
          {
            id: 'w1',
            type: 'api',
            parentId: 'c1',
            name: 'Ticker socket',
            data: {
              type: 'websocket',
              request: {
                url: 'wss://realtime.test/stream',
                method: 'GET',
                headers: [
                  { key: 'X-Trace', value: 'abc' },
                  { key: 'Sec-WebSocket-Protocol', value: 'chat' },
                ],
                queryParams: [{ key: 'env', value: 'prod' }],
                body: { raw: '{"op":"subscribe"}' },
                messages: [
                  { id: 'm1', name: 'Sub', kind: 'text', payload: '{"op":"subscribe"}' },
                ],
              },
            },
          },
        ],
      }),
    );
    const request = imported.collections[0].items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.body.mode).toBe('websocket');
    expect(request.url).toBe('wss://realtime.test/stream?env=prod');
    expect(request.headers.map((header) => header.key)).toEqual(['X-Trace']);
    expect(request.body.websocketSubprotocols).toBe('chat');
    expect(request.body.text).toBe('{"op":"subscribe"}');
    expect(request.body.websocketMessages[0]).toMatchObject({
      id: 'm1',
      name: 'Sub',
      payload: '{"op":"subscribe"}',
    });
  });

  it('exports and reimports WebSocket URL and body', () => {
    const { collection } = collectionWithWebSocket();
    const warnings: string[] = [];
    const encoded = encodeRequestlyCollection(collection, warnings);
    expect(warnings).toEqual([]);
    const document = JSON.parse(encoded);
    expect(document.meta.version).toBe('1.1.0');
    const apiRecord = document.records.find((record: any) => record.type === 'api');
    expect(apiRecord.data.type).toBe('websocket');
    expect(apiRecord.data.request.url).toBe('wss://{{host}}/socket');
    expect(apiRecord.data.request.body.raw).toBe('{"hello":"world"}');
    expect(apiRecord.data.request.subprotocols).toEqual(['chat', 'json']);
    expect(apiRecord.data.request.messages[0]).toMatchObject({
      name: 'Subscribe',
      kind: 'text',
      payload: '{{topic}}',
    });

    const reimported = importRequestly(encoded);
    const request = reimported.collections[0].items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.body.mode).toBe('websocket');
    expect(request.url).toBe('wss://{{host}}/socket');
    expect(request.body.text).toBe('{"hello":"world"}');
    expect(request.body.websocketSubprotocols).toBe('chat, json');
    expect(request.body.websocketMessages[0]).toMatchObject({
      name: 'Subscribe',
      kind: 'text',
      payload: '{{topic}}',
    });
  });
});
