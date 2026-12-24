import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import type {
  ApiCollectionDocument,
  ApiHistoryEntry,
  ApiHistoryPage,
  ApiSendResponse,
  BlobRef,
  CaptureEvent,
  DaemonStatus,
  ExchangeRow,
  ExchangesPage,
  Header,
  PausedRequest,
  ResolvePausedParams,
  SearchExchangesParams,
  SessionExchangesParams,
  SessionRow,
  SessionRow as Session,
  StreamEventsParams,
} from '../shared/contract';
import { readDaemonToken } from './daemon';

type RpcCallback<T> = (error: grpc.ServiceError | null, response: T) => void;
type ProtoClient = Record<string, (...args: any[]) => any> & {
  close?: () => void;
};

function protoPath(): string {
  const candidates: string[] = [];
  if (process.env.HTK_PROTO_PATH) candidates.push(process.env.HTK_PROTO_PATH);
  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'proto', 'htk.proto'));
  }
  const appPath = app.getAppPath();
  candidates.push(path.resolve(appPath, '../../core/crates/htk-proto/proto/htk.proto'));
  candidates.push(path.resolve(appPath, 'core/crates/htk-proto/proto/htk.proto'));
  candidates.push(
    path.resolve(process.cwd(), '../../core/crates/htk-proto/proto/htk.proto'),
  );
  candidates.push(path.resolve(process.cwd(), 'core/crates/htk-proto/proto/htk.proto'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not find htk.proto (looked in ${candidates.join(', ')})`,
  );
}

function normalizeHeader(raw: any): Header {
  return {
    name: String(raw?.name ?? ''),
    value: String(raw?.value ?? ''),
    sensitive: Boolean(raw?.sensitive),
  };
}

function normalizeHeaders(raw: any): Header[] {
  return Array.isArray(raw) ? raw.map(normalizeHeader) : [];
}

function normalizeBlobRef(raw: any): BlobRef | null {
  if (!raw) return null;
  const blobId = String(raw.blobId ?? raw.blob_id ?? '');
  if (!blobId) return null;
  return {
    blobId,
    size: Number(raw.size ?? 0),
    compression: String(raw.compression ?? ''),
  };
}

function normalizeExchange(raw: any): ExchangeRow {
  return {
    id: String(raw?.id ?? ''),
    startedAtUnixMs: Number(raw?.startedAtUnixMs ?? 0),
    method: String(raw?.method ?? 'GET'),
    url: String(raw?.url ?? ''),
    status: Number(raw?.status ?? 0),
    durationMs: Number(raw?.durationMs ?? 0),
    requestBodyBytes: Number(raw?.requestBodyBytes ?? 0),
    responseBodyBytes: Number(raw?.responseBodyBytes ?? 0),
    tls: Boolean(raw?.tls),
    requestHeaders: normalizeHeaders(raw?.requestHeaders),
    responseHeaders: normalizeHeaders(raw?.responseHeaders),
    requestBody: normalizeBlobRef(raw?.requestBody),
    responseBody: normalizeBlobRef(raw?.responseBody),
    httpVersion: String(raw?.httpVersion ?? ''),
    trailers: normalizeHeaders(raw?.trailers),
    requestTrailers: normalizeHeaders(raw?.requestTrailers),
    parentExchangeId: String(raw?.parentExchangeId ?? ''),
  };
}

function normalizeSessionState(value: unknown): string {
  const raw = String(value ?? '');
  if (raw.includes('RECORDING')) return 'recording';
  if (raw.includes('PAUSED')) return 'paused';
  if (raw.includes('CLOSED')) return 'closed';
  if (raw === 'recording' || raw === 'paused' || raw === 'closed') return raw;
  return raw.toLowerCase().replace(/^session_state_/, '');
}

function normalizeSession(raw: any): SessionRow {
  return {
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? ''),
    startedAtUnixMs: Number(raw?.startedAtUnixMs ?? 0),
    endedAtUnixMs: Number(raw?.endedAtUnixMs ?? 0),
    state: normalizeSessionState(raw?.state),
    requestCount: Number(raw?.requestCount ?? 0),
    bytesCaptured: Number(raw?.bytesCaptured ?? 0),
    captureFile: String(raw?.captureFile ?? ''),
  };
}

function normalizeCaptureEvent(raw: any): CaptureEvent {
  const event: CaptureEvent = {
    sessionId: String(raw?.sessionId ?? ''),
    sequence: Number(raw?.sequence ?? 0),
  };
  if (raw?.started) {
    event.started = {
      exchangeId: String(raw.started.exchangeId ?? ''),
      startedAtUnixMs: Number(raw.started.startedAtUnixMs ?? 0),
      method: String(raw.started.method ?? 'GET'),
      url: String(raw.started.url ?? ''),
      httpVersion: String(raw.started.httpVersion ?? ''),
      tls: Boolean(raw.started.tls),
      clientAddress: String(raw.started.clientAddress ?? ''),
      parentExchangeId: String(raw.started.parentExchangeId ?? ''),
    };
  }
  if (raw?.headers) {
    event.headers = {
      exchangeId: String(raw.headers.exchangeId ?? ''),
      statusCode: Number(raw.headers.statusCode ?? 0),
      requestHeaders: normalizeHeaders(raw.headers.requestHeaders),
      responseHeaders: normalizeHeaders(raw.headers.responseHeaders),
    };
  }
  if (raw?.completed) {
    event.completed = {
      exchangeId: String(raw.completed.exchangeId ?? ''),
      endedAtUnixMs: Number(raw.completed.endedAtUnixMs ?? 0),
      statusCode: Number(raw.completed.statusCode ?? 0),
      responseBodyBytes: Number(raw.completed.responseBodyBytes ?? 0),
      requestBody: normalizeBlobRef(raw.completed.requestBody),
      responseBody: normalizeBlobRef(raw.completed.responseBody),
      trailers: normalizeHeaders(raw.completed.trailers),
      requestTrailers: normalizeHeaders(raw.completed.requestTrailers),
    };
  }
  if (raw?.failed) {
    event.failed = {
      exchangeId: String(raw.failed.exchangeId ?? ''),
      code: String(raw.failed.code ?? ''),
      message: String(raw.failed.message ?? ''),
    };
  }
  if (raw?.stats) {
    event.stats = {
      totalRequests: Number(raw.stats.totalRequests ?? 0),
      totalBytes: Number(raw.stats.totalBytes ?? 0),
      activeConnections: Number(raw.stats.activeConnections ?? 0),
      droppedEvents: Number(raw.stats.droppedEvents ?? 0),
    };
  }
  return event;
}

function normalizeApiSendResponse(raw: any): ApiSendResponse {
  const body = Buffer.isBuffer(raw?.body)
    ? raw.body
    : raw?.body
      ? Buffer.from(raw.body)
      : Buffer.alloc(0);
  return {
    status: Number(raw?.status ?? 0),
    headers: normalizeHeaders(raw?.headers),
    bodyBase64: body.toString('base64'),
    trailers: normalizeHeaders(raw?.trailers),
    durationMs: Number(raw?.durationMs ?? 0),
    finalUrl: String(raw?.finalUrl ?? ''),
    redirectCount: Number(raw?.redirectCount ?? 0),
    protocol: String(raw?.protocol ?? ''),
    error: String(raw?.error ?? ''),
    redirectSetCookies: normalizeHeaders(raw?.redirectSetCookies),
  };
}

function normalizeApiHistoryEntry(raw: any): ApiHistoryEntry {
  return {
    id: String(raw?.id ?? ''),
    method: String(raw?.method ?? 'GET'),
    url: String(raw?.url ?? ''),
    status: Number(raw?.status ?? 0),
    durationMs: Number(raw?.durationMs ?? 0),
    startedAtUnixMs: Number(raw?.startedAtUnixMs ?? 0),
    requestDocument: String(raw?.requestDocument ?? ''),
  };
}

function normalizePausedRequest(raw: any): PausedRequest {
  const body = Buffer.isBuffer(raw?.body)
    ? raw.body
    : raw?.body
      ? Buffer.from(raw.body)
      : Buffer.alloc(0);
  return {
    id: String(raw?.id ?? ''),
    method: String(raw?.method ?? 'GET'),
    url: String(raw?.url ?? ''),
    headers: normalizeHeaders(raw?.headers),
    bodyBase64: body.toString('base64'),
    bodyBytes: Number(raw?.bodyBytes ?? 0),
    bodyTruncated: Boolean(raw?.bodyTruncated),
    ruleName: String(raw?.ruleName ?? ''),
    pausedAtUnixMs: Number(raw?.pausedAtUnixMs ?? 0),
    direction: String(raw?.direction ?? '').toLowerCase().includes('response')
      ? 'response'
      : 'request',
    status: Number(raw?.status ?? 0),
    bodyLimitBytes: Number(raw?.bodyLimitBytes ?? 0),
  };
}

export class HtkGrpcClient {
  private client: ProtoClient | null = null;
  private channelKey = '';
  private streamCancel: (() => void) | null = null;

  private ensureClient(): ProtoClient {
    const host = process.env.HTK_DAEMON_HOST?.trim() || '127.0.0.1';
    const port = Number.parseInt(process.env.HTK_DAEMON_PORT ?? '', 10) || 8090;
    const key = `${host}:${port}`;
    if (this.client && this.channelKey === key) return this.client;
    this.close();
    const packageDefinition = protoLoader.loadSync(protoPath(), {
      keepCase: false,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const pkg = grpc.loadPackageDefinition(packageDefinition) as any;
    const CaptureService = pkg.htk.v1.CaptureService;
    const maxMessage = 68 * 1024 * 1024;
    this.client = new CaptureService(key, grpc.credentials.createInsecure(), {
      'grpc.max_receive_message_length': maxMessage,
      'grpc.max_send_message_length': maxMessage,
    }) as ProtoClient;
    this.channelKey = key;
    return this.client;
  }

  private metadata(): grpc.Metadata {
    const metadata = new grpc.Metadata();
    metadata.set('authorization', `Bearer ${readDaemonToken()}`);
    return metadata;
  }

  private unary<T>(
    method: string,
    request: Record<string, unknown>,
    normalize: (raw: any) => T,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let client: ProtoClient;
      let metadata: grpc.Metadata;
      try {
        client = this.ensureClient();
        metadata = this.metadata();
      } catch (error) {
        reject(error);
        return;
      }
      const fn = client[method];
      if (typeof fn !== 'function') {
        reject(new Error(`Unknown daemon RPC ${method}`));
        return;
      }
      fn.call(
        client,
        request,
        metadata,
        (error: grpc.ServiceError | null, response: any) => {
          if (error) {
            reject(new Error(error.details || error.message));
            return;
          }
          try {
            resolve(normalize(response));
          } catch (normalizeError) {
            reject(normalizeError);
          }
        },
      );
    });
  }

  close(): void {
    this.streamCancel?.();
    this.streamCancel = null;
    try {
      this.client?.close?.();
    } catch {
      // ignore
    }
    this.client = null;
    this.channelKey = '';
  }

  resetConnection(): void {
    this.close();
  }

  getStatus(): Promise<DaemonStatus> {
    return this.unary('getStatus', {}, (raw) => ({
      proxyHost: String(raw?.proxyHost ?? ''),
      proxyPort: Number(raw?.proxyPort ?? 0),
      caPath: String(raw?.caPath ?? ''),
      storePath: String(raw?.storePath ?? ''),
      h3Address: String(raw?.h3Address ?? ''),
    }));
  }

  listSessions(limit = 30): Promise<SessionRow[]> {
    return this.unary('listSessions', { limit }, (raw) =>
      (raw?.sessions ?? []).map(normalizeSession),
    );
  }

  startSession(name = 'desktop'): Promise<SessionRow> {
    return this.unary('startSession', { name }, normalizeSession);
  }

  stopSession(sessionId = ''): Promise<SessionRow> {
    return this.unary('stopSession', { sessionId }, normalizeSession);
  }

  pauseSession(sessionId = ''): Promise<SessionRow> {
    return this.unary('pauseSession', { sessionId }, normalizeSession);
  }

  resumeSession(sessionId = ''): Promise<SessionRow> {
    return this.unary('resumeSession', { sessionId }, normalizeSession);
  }

  searchExchanges(params: SearchExchangesParams): Promise<ExchangesPage> {
    return this.unary(
      'searchExchanges',
      {
        query: params.query ?? '',
        sessionId: params.sessionId ?? '',
        limit: params.limit ?? 200,
        offset: params.offset ?? 0,
        method: params.method ?? '',
        statusClass: params.statusClass ?? 0,
        hostContains: params.hostContains ?? '',
        protocol: params.protocol ?? '',
      },
      (raw) => ({
        exchanges: (raw?.exchanges ?? []).map(normalizeExchange),
        total: Number(raw?.total ?? 0),
      }),
    );
  }

  sessionExchanges(params: SessionExchangesParams): Promise<ExchangesPage> {
    return this.unary(
      'getSessionExchanges',
      {
        sessionId: params.sessionId,
        limit: params.limit ?? 500,
        offset: params.offset ?? 0,
      },
      (raw) => ({
        exchanges: (raw?.exchanges ?? []).map(normalizeExchange),
        total: Number(raw?.total ?? 0),
      }),
    );
  }

  async blob(
    blobId: string,
    offset = 0,
    length = 0,
  ): Promise<{ base64: string; size: number }> {
    const raw = await this.unary('getBlobRange', { blobId, offset, length }, (value) => value);
    const data = Buffer.isBuffer(raw?.data)
      ? raw.data
      : raw?.data
        ? Buffer.from(raw.data)
        : Buffer.alloc(0);
    return { base64: data.toString('base64'), size: data.length };
  }

  subscribeCapture(
    params: StreamEventsParams,
    onEvent: (event: CaptureEvent) => void,
    onError: (message: string) => void,
  ): void {
    this.cancelCapture();
    let client: ProtoClient;
    let metadata: grpc.Metadata;
    try {
      client = this.ensureClient();
      metadata = this.metadata();
    } catch (error) {
      onError(String(error));
      return;
    }
    const request = {
      sessionId: params.sessionId ?? '',
      fromSequence: 0,
      filter: {
        includeHosts: params.filter?.includeHosts ?? [],
        excludeHosts: params.filter?.excludeHosts ?? [],
        methods: params.filter?.methods ?? [],
        statusClasses: params.filter?.statusClasses ?? [],
        text: params.filter?.text ?? '',
      },
    };
    const call = client.streamEvents(request, metadata) as grpc.ClientReadableStream<any>;
    let ended = false;
    call.on('data', (raw: any) => {
      try {
        onEvent(normalizeCaptureEvent(raw));
      } catch (error) {
        onError(String(error));
      }
    });
    call.on('error', (error: grpc.ServiceError) => {
      if (ended) return;
      ended = true;
      onError(error.details || error.message);
    });
    call.on('end', () => {
      ended = true;
    });
    this.streamCancel = () => {
      ended = true;
      try {
        call.cancel();
      } catch {
        // ignore
      }
    };
  }

  cancelCapture(): void {
    this.streamCancel?.();
    this.streamCancel = null;
  }

  listApiCollections(): Promise<ApiCollectionDocument[]> {
    return this.unary('listApiCollections', {}, (raw) =>
      (raw?.collections ?? []).map((doc: any) => ({
        id: String(doc?.id ?? ''),
        name: String(doc?.name ?? ''),
        document: String(doc?.document ?? ''),
        updatedAtUnixMs: Number(doc?.updatedAtUnixMs ?? 0),
      })),
    );
  }

  saveApiCollection(
    document: ApiCollectionDocument,
  ): Promise<ApiCollectionDocument> {
    return this.unary(
      'saveApiCollection',
      {
        id: document.id,
        name: document.name,
        document: document.document,
        updatedAtUnixMs: document.updatedAtUnixMs,
      },
      (raw) => ({
        id: String(raw?.id ?? ''),
        name: String(raw?.name ?? ''),
        document: String(raw?.document ?? ''),
        updatedAtUnixMs: Number(raw?.updatedAtUnixMs ?? 0),
      }),
    );
  }

  sendApiRequest(document: string): Promise<ApiSendResponse> {
    return this.unary('sendApiRequest', { document }, normalizeApiSendResponse);
  }

  listApiHistory(offset = 0, limit = 100): Promise<ApiHistoryPage> {
    return this.unary(
      'listApiHistory',
      { offset, limit },
      (raw) => ({
        entries: (raw?.entries ?? []).map(normalizeApiHistoryEntry),
        total: Number(raw?.total ?? 0),
      }),
    );
  }

  async getRules(): Promise<string> {
    return this.unary('getRules', {}, (raw) => String(raw?.json ?? ''));
  }

  async setRules(json: string): Promise<string> {
    return this.unary('setRules', { json }, (raw) => String(raw?.json ?? ''));
  }

  listPaused(): Promise<PausedRequest[]> {
    return this.unary('listPaused', {}, (raw) =>
      (raw?.requests ?? []).map(normalizePausedRequest),
    );
  }

  async resolvePaused(params: ResolvePausedParams): Promise<void> {
    const request: Record<string, unknown> = {
      id: params.id,
      action: params.continueRequest
        ? 'PAUSE_ACTION_CONTINUE'
        : 'PAUSE_ACTION_ABORT',
      overrideHeaders: params.headers ?? [],
    };
    if (params.bodyBase64 !== undefined) {
      request.overrideBody = Buffer.from(params.bodyBase64, 'base64');
    }
    if (params.status !== undefined) {
      request.overrideStatus = params.status;
    }
    await this.unary('resolvePaused', request, () => undefined);
  }
}
