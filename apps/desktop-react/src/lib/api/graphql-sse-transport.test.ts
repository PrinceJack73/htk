import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { StreamHttpEventRow } from '@shared/contract';
import { HttpStreamManager } from '../../../electron/http-stream';
import { base64ToBytes, bytesToUtf8 } from './encoding';
import {
  GraphqlIncrementalResponseProcessor,
  graphqlIncrementalEnvelope,
} from './graphql-incremental';
import { SseParser } from './sse';
import { interpretGraphqlSseEvent } from './graphql-subscription';

interface TestServer {
  url: string;
  close(): Promise<void>;
}

const servers: TestServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

function listen(
  handler: http.RequestListener,
): Promise<TestServer> {
  return new Promise((resolve) => {
    const sockets = new Set<import('node:net').Socket>();
    const server = http.createServer(handler);
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      const entry: TestServer = {
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      };
      servers.push(entry);
      resolve(entry);
    });
  });
}

function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('Timed out waiting for condition'));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

function createStream(
  serverUrl: string,
  options: {
    path: string;
    method?: string;
    headers?: { name: string; value: string }[];
    body?: string;
    timeoutMs?: number;
    route?: 'direct';
  },
): {
  events: StreamHttpEventRow[];
  manager: HttpStreamManager<string>;
  start: () => ReturnType<HttpStreamManager<string>['start']>;
} {
  const events: StreamHttpEventRow[] = [];
  const manager = new HttpStreamManager<string>((_sender, event) => {
    events.push(event);
  });
  return {
    events,
    manager,
    start: () =>
      manager.start(
        'test-sender',
        {
          url: `${serverUrl}${options.path}`,
          method: options.method ?? 'POST',
          headers: options.headers ?? [],
          bodyBase64: options.body
            ? Buffer.from(options.body, 'utf8').toString('base64')
            : '',
          timeoutMs: options.timeoutMs ?? 5000,
          verifyTls: true,
          label: 'GraphQL test stream',
        },
        {},
      ),
  };
}

describe('GraphQL-over-SSE local HTTP transport', () => {
  it('streams chunked SSE events, errors and malformed events over a real HTTP connection', async () => {
    let receivedHeaders: http.IncomingHttpHeaders = {};
    let receivedBody = '';
    const server = await listen((req, res) => {
      if (req.url === '/graphql' && req.method === 'POST') {
        receivedHeaders = req.headers;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          receivedBody = Buffer.concat(chunks).toString('utf8');
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write('event: next\ndata: {"data":{"tick":1}}\n\n');
          setTimeout(() => {
            res.write('event: next\ndata: {"payload":{"data":{"tick":2}}}\n\n');
          }, 15);
          setTimeout(() => {
            res.write('event: next\ndata: {broken-json\n\n');
          }, 30);
          setTimeout(() => {
            res.write('event: error\ndata: {"message":"stream failed"}\n\n');
          }, 45);
          setTimeout(() => {
            res.write('event: complete\ndata: [DONE]\n\n');
            res.end();
          }, 60);
        });
      } else {
        res.statusCode = 404;
        res.end('not found');
      }
    });

    const stream = createStream(server.url, {
      path: '/graphql',
      headers: [
        { name: 'Accept', value: 'text/event-stream' },
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Authorization', value: 'Bearer test-token' },
      ],
      body: JSON.stringify({
        query: 'subscription Ticks { tick }',
        variables: {},
        operationName: 'Ticks',
      }),
    });
    const started = stream.start();
    expect(started).toMatchObject({ route: 'direct' });
    expect(started.error).toBeUndefined();
    await waitFor(
      () => stream.events.some((event) => event.kind === 'end' || event.kind === 'error'),
    );

    expect(receivedHeaders.accept).toBe('text/event-stream');
    expect(receivedHeaders['content-type']).toContain('application/json');
    expect(receivedHeaders.authorization).toBe('Bearer test-token');
    expect(receivedHeaders['accept-encoding']).toBe('identity');
    expect(JSON.parse(receivedBody)).toMatchObject({
      query: 'subscription Ticks { tick }',
      operationName: 'Ticks',
    });

    const headersEvent = stream.events.find((event) => event.kind === 'headers');
    expect(headersEvent).toMatchObject({
      status: 200,
      route: 'direct',
    });
    expect(
      headersEvent?.headers?.find((header) => header.name.toLowerCase() === 'content-type')
        ?.value,
    ).toContain('text/event-stream');
    expect(stream.events.some((event) => event.kind === 'end')).toBe(true);
    expect(stream.events.some((event) => event.kind === 'error')).toBe(false);

    const wireText = stream.events
      .filter((event) => event.kind === 'data')
      .map((event) => bytesToUtf8(base64ToBytes(event.dataBase64 ?? '')))
      .join('');
    const parser = new SseParser();
    const sseEvents = [...parser.push(wireText), ...parser.finish()];
    expect(sseEvents).toHaveLength(5);
    expect(sseEvents.map((event) => interpretGraphqlSseEvent(event).kind)).toEqual([
      'next',
      'next',
      'malformed',
      'error',
      'complete',
    ]);
    expect(interpretGraphqlSseEvent(sseEvents[0])).toMatchObject({
      kind: 'next',
      payload: { data: { tick: 1 } },
    });
    expect(interpretGraphqlSseEvent(sseEvents[1])).toMatchObject({
      kind: 'next',
      payload: { data: { tick: 2 } },
    });
    expect(interpretGraphqlSseEvent(sseEvents[3])).toMatchObject({
      kind: 'error',
      error: '{"message":"stream failed"}',
    });
  });

  it('retries with GET query parameters and streams events from the GET endpoint', async () => {
    let getUrlHref = '';
    const server = await listen((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(405, { Allow: 'GET', 'Content-Type': 'text/plain' });
        res.end('Method Not Allowed');
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/graphql')) {
        getUrlHref = req.url;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: next\ndata: {"data":{"tick":1}}\n\n');
        res.write('event: next\ndata: {"data":{"tick":2}}\n\n');
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const post = createStream(server.url, {
      path: '/graphql',
      method: 'POST',
      headers: [
        { name: 'Accept', value: 'text/event-stream' },
        { name: 'Content-Type', value: 'application/json' },
      ],
      body: '{"query":"subscription S { s }"}',
    });
    post.start();
    await waitFor(() => post.events.some((event) => event.kind === 'headers'));
    const headers = post.events.find((event) => event.kind === 'headers');
    expect(headers?.status).toBe(405);
    await waitFor(() => post.events.some((event) => event.kind === 'end'));

    const get = createStream(server.url, {
      path: '/graphql?query=subscription%20S%20%7B%20s%20%7D&variables=%7B%7D&operationName=S',
      method: 'GET',
      headers: [{ name: 'Accept', value: 'text/event-stream' }],
    });
    get.start();
    await waitFor(() => get.events.some((event) => event.kind === 'end'));
    const getUrl = new URL(getUrlHref, 'http://127.0.0.1');
    expect(getUrl.searchParams.get('query')).toBe('subscription S { s }');
    expect(getUrl.searchParams.get('variables')).toBe('{}');
    expect(getUrl.searchParams.get('operationName')).toBe('S');
    const text = get.events
      .filter((event) => event.kind === 'data')
      .map((event) => bytesToUtf8(base64ToBytes(event.dataBase64 ?? '')))
      .join('');
    const parser = new SseParser();
    const events = [...parser.push(text), ...parser.finish()];
    expect(events.map((event) => JSON.parse(event.data))).toEqual([
      { data: { tick: 1 } },
      { data: { tick: 2 } },
    ]);
  });

  it('routes streaming requests through the daemon proxy with capture headers when configured', async () => {
    let proxyRequestUrl = '';
    let returnExchangeHeader = '';
    const server = await listen((req, res) => {
      proxyRequestUrl = req.url ?? '';
      returnExchangeHeader = String(req.headers['x-htk-return-exchange-id'] ?? '');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'X-Htk-Exchange-Id': 'ex-captured-1',
      });
      res.write('event: next\ndata: {"data":{"via":"proxy"}}\n\n');
      res.end();
    });
    const events: StreamHttpEventRow[] = [];
    const manager = new HttpStreamManager<string>((_sender, event) => {
      events.push(event);
    });
    const address = server.url.replace('http://', '');
    const [host, port] = address.split(':');
    const started = manager.start(
      'sender',
      {
        url: 'http://capture.test/graphql',
        method: 'POST',
        headers: [
          { name: 'Accept', value: 'text/event-stream' },
          { name: 'Content-Type', value: 'application/json' },
        ],
        bodyBase64: Buffer.from('{"query":"subscription S { s }"}').toString('base64'),
        timeoutMs: 3000,
        verifyTls: true,
      },
      { proxy: { host, port: Number(port) } },
    );
    expect(started.route).toBe('proxy');
    await waitFor(() => events.some((event) => event.kind === 'end'));
    expect(proxyRequestUrl).toBe('http://capture.test/graphql');
    expect(returnExchangeHeader).toBe('1');
    const headersEvent = events.find((event) => event.kind === 'headers');
    expect(headersEvent).toMatchObject({
      status: 200,
      route: 'proxy',
      exchangeId: 'ex-captured-1',
    });
    expect(
      headersEvent?.headers?.some(
        (header) => header.name.toLowerCase() === 'x-htk-exchange-id',
      ),
    ).toBe(false);
  });

  it('cancels an active SSE stream and closes the underlying server connection', async () => {
    let serverSawClose = false;
    const server = await listen((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: next\ndata: {"data":{"tick":1}}\n\n');
      req.on('close', () => {
        serverSawClose = true;
      });
      res.on('close', () => {
        serverSawClose = true;
      });
    });

    const stream = createStream(server.url, {
      path: '/slow',
      headers: [{ name: 'Accept', value: 'text/event-stream' }],
      body: '{"query":"subscription S { s }"}',
    });
    const started = stream.start();
    await waitFor(() => stream.events.some((event) => event.kind === 'data'));
    stream.manager.cancel(started.streamId);
    await waitFor(() =>
      stream.events.some(
        (event) => event.kind === 'cancelled' || event.kind === 'error',
      ),
    );
    const terminal = stream.events.find(
      (event) => event.kind === 'cancelled' || event.kind === 'error',
    );
    expect(terminal?.kind).toBe('cancelled');
    expect(stream.events.some((event) => event.kind === 'end')).toBe(false);
    await waitFor(() => serverSawClose);
  });

  it('times out when the server never sends response headers', async () => {
    let requestClosed = false;
    const server = await listen((req) => {
      req.on('close', () => {
        requestClosed = true;
      });
    });
    const stream = createStream(server.url, {
      path: '/hang',
      headers: [{ name: 'Accept', value: 'text/event-stream' }],
      body: '{"query":"subscription S { s }"}',
      timeoutMs: 80,
    });
    stream.start();
    await waitFor(
      () => stream.events.some((event) => event.kind === 'error'),
      2000,
    );
    const error = stream.events.find((event) => event.kind === 'error');
    expect(error?.error).toMatch(/timed out after 80 ms/);
    await waitFor(() => requestClosed);
  });

  it('streams multipart/mixed incremental GraphQL patches progressively', async () => {
    const boundary = 'graphql';
    const server = await listen((req, res) => {
      res.writeHead(200, {
        'Content-Type': `multipart/mixed; boundary="${boundary}"; deferSpec=20220824`,
        'Cache-Control': 'no-cache',
      });
      const part = (payload: unknown) =>
        `\r\n--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(payload)}\r\n`;
      res.write(part({ data: { user: { id: '1' }, items: ['a'] }, hasNext: true }));
      setTimeout(() => {
        res.write(
          part({
            incremental: [{ path: ['user'], data: { name: 'Ada' }, label: 'User' }],
            hasNext: true,
          }),
        );
      }, 60);
      setTimeout(() => {
        res.write(
          part({
            incremental: [{ path: ['items'], items: ['b'] }],
            hasNext: false,
          }),
        );
      }, 150);
      setTimeout(() => {
        res.write(`--${boundary}--\r\n`);
        res.end();
      }, 260);
    });

    const stream = createStream(server.url, {
      path: '/graphql',
      headers: [
        {
          name: 'Accept',
          value: 'multipart/mixed;deferSpec=20220824, application/json',
        },
        { name: 'Content-Type', value: 'application/json' },
      ],
      body: '{"query":"query Q { user { id ... @defer { name } } }"}',
    });
    stream.start();
    await waitFor(() => stream.events.some((event) => event.kind === 'headers'));
    const headersEvent = stream.events.find((event) => event.kind === 'headers');
    const contentType =
      headersEvent?.headers?.find((header) => header.name.toLowerCase() === 'content-type')
        ?.value ?? '';
    const processor = new GraphqlIncrementalResponseProcessor(contentType);
    let progressiveUpdateSeen = false;
    let sawUserPatchBeforeEnd = false;
    const applied: ReturnType<GraphqlIncrementalResponseProcessor['finish']> = [];
    const processNewEvents = () => {
      const dataEvents = stream.events.filter((event) => event.kind === 'data');
      for (const event of dataEvents.slice(processed)) {
        const updates = processor.pushBytes(base64ToBytes(event.dataBase64 ?? ''));
        applied.push(...updates);
        if (updates.length > 0) {
          progressiveUpdateSeen = true;
          const envelope = graphqlIncrementalEnvelope(processor.mergeState);
          if (
            !stream.events.some((item) => item.kind === 'end') &&
            (envelope.data as { user?: { name?: string } })?.user?.name === 'Ada'
          ) {
            sawUserPatchBeforeEnd = true;
          }
        }
      }
      processed = dataEvents.length;
    };
    let processed = 0;
    const poll = setInterval(processNewEvents, 2);
    await waitFor(() => stream.events.some((event) => event.kind === 'end'));
    clearInterval(poll);
    processNewEvents();
    applied.push(...processor.finish());
    expect(progressiveUpdateSeen).toBe(true);
    expect(sawUserPatchBeforeEnd).toBe(true);
    expect(graphqlIncrementalEnvelope(processor.mergeState)).toEqual({
      data: { user: { id: '1', name: 'Ada' }, items: ['a', 'b'] },
    });
    expect(processor.mergeState.labels).toEqual(['User']);
    expect(processor.mergeState.completed).toBe(true);
    expect(processor.mergeState.patchCount).toBe(2);
  });
});
