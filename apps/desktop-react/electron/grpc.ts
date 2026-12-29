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
  ApiStreamEnvelope,
  ApiStreamEventRow,
  BlobRef,
  CaptureEvent,
  CaCertificateResult,
  DaemonStatus,
  ExchangeRow,
  ExchangesPage,
  Header,
  PairedDeviceRow,
  PairingOfferRow,
  PausedRequest,
  RemoteStatusRow,
  ReplayParams,
  ReplayResultRow,
  ResolvePausedParams,
  SearchExchangesParams,
  SendWsFrameParams,
  SendWsFramesParams,
  SessionExchangesParams,
  SessionRow,
  SseEventRow,
  SseEventsResult,
  StreamEventsParams,
  WebSocketFrameRow,
  WsFramePageResult,
} from '../shared/contract';
import { readDaemonToken } from './daemon';
import { describeError } from './paths';

type ProtoClient = Record<string, (...args: any[]) => any> & {
  close?: () => void;
};

type ApiStreamCallback = (envelope: ApiStreamEnvelope) => void;

interface ApiStreamEntry {
  id: string;
  kind: 'server' | 'bidi';
  call: any;
  writable?: any;
  closed: boolean;
  inputClosed?: boolean;
}

const DEFAULT_MAX_FRAME_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 68 * 1024 * 1024;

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

function toBuffer(value: any): Buffer {
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  if (
    typeof value === 'object' &&
    value.type === 'Buffer' &&
    Array.isArray(value.data)
  ) {
    return Buffer.from(value.data);
  }
  return Buffer.alloc(0);
}

function toBase64(value: any): string {
  return toBuffer(value).toString('base64');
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
    ...(Number(raw?.dnsMs ?? 0) > 0 ? { dnsMs: Number(raw.dnsMs) } : {}),
    ...(Number(raw?.connectMs ?? 0) > 0 ? { connectMs: Number(raw.connectMs) } : {}),
    ...(Number(raw?.tlsMs ?? 0) > 0 ? { tlsMs: Number(raw.tlsMs) } : {}),
    ...(Number(raw?.ttfbMs ?? 0) > 0 ? { ttfbMs: Number(raw.ttfbMs) } : {}),
    ...(Number(raw?.downloadMs ?? 0) > 0 ? { downloadMs: Number(raw.downloadMs) } : {}),
  };
}

function normalizeSessionState(value: unknown): string {
  const raw = String(value ?? '');
  const lower = raw.toLowerCase();
  if (lower.includes('recording')) return 'recording';
  if (lower.includes('paused')) return 'paused';
  if (lower.includes('closed')) return 'closed';
  if (raw === 'recording' || raw === 'paused' || raw === 'closed') return raw;
  return lower.replace(/^session_state_/, '');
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
      timing: raw.completed.timing
        ? {
            dnsMs: Number(raw.completed.timing.dnsMs ?? raw.completed.timing.dns_ms ?? 0),
            connectMs: Number(raw.completed.timing.connectMs ?? raw.completed.timing.connect_ms ?? 0),
            tlsMs: Number(raw.completed.timing.tlsMs ?? raw.completed.timing.tls_ms ?? 0),
            ttfbMs: Number(raw.completed.timing.ttfbMs ?? raw.completed.timing.ttfb_ms ?? 0),
            downloadMs: Number(raw.completed.timing.downloadMs ?? raw.completed.timing.download_ms ?? 0),
          }
        : undefined,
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
  const num = (camel: string, snake: string): number =>
    Number(raw?.[camel] ?? raw?.[snake] ?? 0);
  const certificateCn = String(raw?.certificateCn ?? raw?.certificate_cn ?? '');
  const certificateIssuerCn = String(
    raw?.certificateIssuerCn ?? raw?.certificate_issuer_cn ?? '',
  );
  const certificateValidUntil = String(
    raw?.certificateValidUntil ?? raw?.certificate_valid_until ?? '',
  );
  return {
    status: Number(raw?.status ?? 0),
    headers: normalizeHeaders(raw?.headers),
    bodyBase64: toBase64(raw?.body),
    trailers: normalizeHeaders(raw?.trailers),
    durationMs: Number(raw?.durationMs ?? 0),
    finalUrl: String(raw?.finalUrl ?? ''),
    redirectCount: Number(raw?.redirectCount ?? 0),
    protocol: String(raw?.protocol ?? ''),
    error: String(raw?.error ?? ''),
    redirectSetCookies: normalizeHeaders(raw?.redirectSetCookies),
    timings: {
      prepareMs: num('prepareMs', 'prepare_ms'),
      socketMs: num('socketMs', 'socket_ms'),
      dnsMs: num('dnsMs', 'dns_ms'),
      tcpMs: num('tcpMs', 'tcp_ms'),
      tlsMs: num('tlsMs', 'tls_ms'),
      ttfbMs: num('ttfbMs', 'ttfb_ms'),
      downloadMs: num('downloadMs', 'download_ms'),
      processMs: num('processMs', 'process_ms'),
    },
    certificate: {
      cn: certificateCn,
      issuerCn: certificateIssuerCn,
      validUntil: certificateValidUntil,
    },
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
  const directionRaw = String(raw?.direction ?? '').toLowerCase();
  return {
    id: String(raw?.id ?? ''),
    method: String(raw?.method ?? 'GET'),
    url: String(raw?.url ?? ''),
    headers: normalizeHeaders(raw?.headers),
    bodyBase64: toBase64(raw?.body),
    bodyBytes: Number(raw?.bodyBytes ?? 0),
    bodyTruncated: Boolean(raw?.bodyTruncated),
    ruleName: String(raw?.ruleName ?? ''),
    pausedAtUnixMs: Number(raw?.pausedAtUnixMs ?? 0),
    direction:
      directionRaw.includes('response') || directionRaw === '2'
        ? 'response'
        : 'request',
    status: Number(raw?.status ?? 0),
    bodyLimitBytes: Number(raw?.bodyLimitBytes ?? 0),
  };
}

function normalizeWsFrame(raw: any): WebSocketFrameRow {
  const sequence = Number(raw?.sequence ?? 0);
  return {
    sequence,
    clientToServer: Boolean(raw?.clientToServer),
    opcode: Number(raw?.opcode ?? 0),
    length: Number(raw?.length ?? 0),
    timestampMs: Number(raw?.timestampMs ?? 0),
    previewBase64: toBase64(raw?.preview),
    truncated: Boolean(raw?.truncated),
    payloadBlobId: String(raw?.payloadBlobId ?? ''),
    payloadTruncated: Boolean(raw?.payloadTruncated),
    payloadSize: Number(raw?.payloadSize ?? 0),
    messageFirstSequence: Number(raw?.messageFirstSequence ?? sequence),
    messageBytes: Number(raw?.messageBytes ?? 0),
    reassembled: Boolean(raw?.reassembled),
    payloadHexTruncated: Boolean(raw?.payloadHexTruncated),
    injected: Boolean(raw?.injected),
  };
}

function normalizeSseEvent(raw: any): SseEventRow {
  const row: SseEventRow = {
    exchangeId: String(raw?.exchangeId ?? ''),
    sequence: Number(raw?.sequence ?? 0),
    event: String(raw?.event ?? ''),
    id: String(raw?.id ?? ''),
    dataPreviewBase64: toBase64(raw?.dataPreview),
    dataBlobId: String(raw?.dataBlobId ?? ''),
    dataSize: Number(raw?.dataSize ?? 0),
    dataBytes: Number(raw?.dataBytes ?? 0),
    truncated: Boolean(raw?.truncated),
    timestampMs: Number(raw?.timestampMs ?? 0),
    dataBase64: toBase64(raw?.data),
  };
  if (
    raw &&
    Object.prototype.hasOwnProperty.call(raw, 'retry') &&
    raw.retry !== null &&
    raw.retry !== undefined
  ) {
    row.retry = Number(raw.retry);
  }
  return row;
}

function normalizeApiStreamEvent(raw: any): ApiStreamEventRow {
  return {
    kind: String(raw?.kind ?? ''),
    status: Number(raw?.status ?? 0),
    headers: normalizeHeaders(raw?.headers),
    dataBase64: toBase64(raw?.data),
    trailers: normalizeHeaders(raw?.trailers),
    durationMs: Number(raw?.durationMs ?? 0),
    finalUrl: String(raw?.finalUrl ?? ''),
    redirectCount: Number(raw?.redirectCount ?? 0),
    protocol: String(raw?.protocol ?? ''),
    error: String(raw?.error ?? ''),
  };
}

function normalizePairingOffer(raw: any): PairingOfferRow {
  return {
    pairingId: String(raw?.pairingId ?? ''),
    code: String(raw?.code ?? ''),
    expiresAtUnixMs: Number(raw?.expiresAtUnixMs ?? 0),
    hostCertificateFingerprintBase64: toBase64(raw?.hostCertificateFingerprint),
    host: String(raw?.host ?? ''),
    port: Number(raw?.port ?? 0),
    hostCertificateBase64: toBase64(raw?.hostCertificate),
  };
}

function normalizePairedDevice(raw: any): PairedDeviceRow {
  return {
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? ''),
    kind: String(raw?.kind ?? ''),
    createdAtUnixMs: Number(raw?.createdAtUnixMs ?? 0),
    lastSeenUnixMs: Number(raw?.lastSeenUnixMs ?? 0),
  };
}

function normalizeRemoteStatus(raw: any): RemoteStatusRow {
  return {
    enabled: Boolean(raw?.enabled),
    listen: String(raw?.listen ?? ''),
    certificateFingerprintBase64: toBase64(raw?.certificateFingerprint),
    certificateBase64: toBase64(raw?.certificate),
    pairedDevices: Number(raw?.pairedDevices ?? 0),
    error: String(raw?.error ?? ''),
  };
}

function normalizeReplayResult(raw: any): ReplayResultRow {
  const started = raw?.started ?? {};
  const completed = raw?.completed ?? {};
  const startedAtUnixMs = Number(started.startedAtUnixMs ?? 0);
  const endedAtUnixMs = Number(completed.endedAtUnixMs ?? 0);
  const durationMs =
    startedAtUnixMs > 0 && endedAtUnixMs >= startedAtUnixMs
      ? endedAtUnixMs - startedAtUnixMs
      : 0;
  return {
    exchangeId: String(started.exchangeId ?? completed.exchangeId ?? ''),
    method: String(started.method ?? ''),
    url: String(started.url ?? ''),
    status: Number(completed.statusCode ?? 0),
    durationMs,
    startedAtUnixMs,
    requestHeaders: normalizeHeaders(
      started.requestHeaders ?? raw?.requestHeaders,
    ),
    responseHeaders: normalizeHeaders(
      completed.responseHeaders ?? raw?.responseHeaders,
    ),
    trailers: normalizeHeaders(completed.trailers ?? raw?.trailers),
    redirectCount: Number(raw?.redirectCount ?? 0),
    requestBody: normalizeBlobRef(completed.requestBody),
    responseBody: normalizeBlobRef(completed.responseBody),
  };
}

/** Proto enum values are serialized by their canonical full names. */
function pauseActionValue(continueRequest: boolean): string {
  return continueRequest ? 'PAUSE_ACTION_CONTINUE' : 'PAUSE_ACTION_ABORT';
}

function webSocketDirectionValue(clientToServer: boolean): string {
  return clientToServer
    ? 'WEB_SOCKET_DIRECTION_CLIENT_TO_SERVER'
    : 'WEB_SOCKET_DIRECTION_SERVER_TO_CLIENT';
}

function apiErrorEvent(message: string): ApiStreamEventRow {
  return {
    kind: 'error',
    status: 0,
    headers: [],
    dataBase64: '',
    trailers: [],
    durationMs: 0,
    finalUrl: '',
    redirectCount: 0,
    protocol: '',
    error: message,
  };
}

export class HtkGrpcClient {
  private captureClient: ProtoClient | null = null;
  private pairingClient: ProtoClient | null = null;
  private channelKey = '';
  private streamCancel: (() => void) | null = null;
  private apiStreams = new Map<string, ApiStreamEntry>();
  private apiStreamCounter = 0;
  private pendingUnaryRequests = new Map<string, () => void>();
  private apiStreamListener: ApiStreamCallback | null = null;

  setApiStreamListener(listener: ApiStreamCallback | null): void {
    this.apiStreamListener = listener;
  }

  private ensureClients(): { capture: ProtoClient; pairing: ProtoClient } {
    const host = process.env.HTK_DAEMON_HOST?.trim() || '127.0.0.1';
    const port = Number.parseInt(process.env.HTK_DAEMON_PORT ?? '', 10) || 8090;
    const key = `${host}:${port}`;
    if (
      this.captureClient &&
      this.pairingClient &&
      this.channelKey === key
    ) {
      return { capture: this.captureClient, pairing: this.pairingClient };
    }
    this.close();
    const packageDefinition = protoLoader.loadSync(protoPath(), {
      keepCase: false,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const pkg = grpc.loadPackageDefinition(packageDefinition) as any;
    const CaptureService = pkg?.htk?.v1?.CaptureService;
    const PairingService = pkg?.htk?.v1?.PairingService;
    if (!CaptureService || !PairingService) {
      throw new Error('htk.proto did not define CaptureService and PairingService');
    }
    const options: grpc.ClientOptions = {
      'grpc.max_receive_message_length': MAX_MESSAGE_BYTES,
      'grpc.max_send_message_length': MAX_MESSAGE_BYTES,
    };
    this.captureClient = new CaptureService(
      key,
      grpc.credentials.createInsecure(),
      options,
    ) as ProtoClient;
    this.pairingClient = new PairingService(
      key,
      grpc.credentials.createInsecure(),
      options,
    ) as ProtoClient;
    this.channelKey = key;
    return { capture: this.captureClient, pairing: this.pairingClient };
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
    clientKind: 'capture' | 'pairing' = 'capture',
    cancelKey?: string,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let client: ProtoClient;
      let metadata: grpc.Metadata;
      try {
        const clients = this.ensureClients();
        client = clientKind === 'pairing' ? clients.pairing : clients.capture;
        metadata = this.metadata();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(describeError(error)));
        return;
      }
      const fn = client[method];
      if (typeof fn !== 'function') {
        reject(new Error(`Unknown daemon RPC ${method}`));
        return;
      }
      let call: { cancel?: () => void } | null = null;
      let settled = false;
      const clearCancel = () => {
        if (cancelKey && this.pendingUnaryRequests.get(cancelKey) === cancelCall) {
          this.pendingUnaryRequests.delete(cancelKey);
        }
      };
      const cancelCall = () => {
        if (settled) return;
        settled = true;
        if (cancelKey) this.pendingUnaryRequests.delete(cancelKey);
        try {
          call?.cancel?.();
        } catch {
          // Ignore cancellation failures.
        }
        reject(new Error('Request cancelled.'));
      };
      if (cancelKey) this.pendingUnaryRequests.set(cancelKey, cancelCall);
      try {
        call = fn.call(
          client,
          request,
          metadata,
          (error: grpc.ServiceError | null, response: any) => {
            if (settled) return;
            settled = true;
            clearCancel();
            if (error) {
              reject(
                new Error(error.details || error.message || String(error.code)),
              );
              return;
            }
            try {
              resolve(normalize(response));
            } catch (normalizeError) {
              reject(normalizeError);
            }
          },
        );
      } catch (error) {
        if (!settled) {
          settled = true;
          clearCancel();
          reject(new Error(describeError(error)));
        }
      }
    });
  }

  cancelApiRequest(requestId: string): void {
    const cancel = this.pendingUnaryRequests.get(String(requestId ?? ''));
    if (cancel) cancel();
  }

  close(): void {
    this.cancelCapture();
    for (const cancel of Array.from(this.pendingUnaryRequests.values())) {
      try {
        cancel();
      } catch {
        // ignore
      }
    }
    this.pendingUnaryRequests.clear();
    for (const entry of Array.from(this.apiStreams.values())) {
      entry.closed = true;
      try {
        entry.call?.cancel?.();
      } catch {
        // ignore
      }
    }
    this.apiStreams.clear();
    try {
      this.captureClient?.close?.();
    } catch {
      // ignore
    }
    try {
      this.pairingClient?.close?.();
    } catch {
      // ignore
    }
    this.captureClient = null;
    this.pairingClient = null;
    this.channelKey = '';
  }

  resetConnection(): void {
    for (const entry of this.apiStreams.values()) {
      this.emitApiStream(
        entry.id,
        apiErrorEvent('The daemon connection was reset.'),
      );
    }
    this.close();
  }

  // ---------------------------------------------------------------- status / sessions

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

  renameSession(sessionId: string, name: string): Promise<SessionRow> {
    return this.unary(
      'renameSession',
      { sessionId, name },
      normalizeSession,
    );
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.unary('deleteSession', { sessionId }, () => undefined);
  }

  // ---------------------------------------------------------------- capture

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
    const raw = await this.unary(
      'getBlobRange',
      { blobId, offset, length },
      (value) => value,
    );
    const data = toBuffer(raw?.data);
    return { base64: data.toString('base64'), size: data.length };
  }

  subscribeCapture(
    params: StreamEventsParams,
    onEvent: (event: CaptureEvent) => void,
    onError: (message: string) => void,
  ): { ok: boolean; error?: string } {
    this.cancelCapture();
    let client: ProtoClient;
    let metadata: grpc.Metadata;
    try {
      client = this.ensureClients().capture;
      metadata = this.metadata();
    } catch (error) {
      const message = describeError(error);
      onError(message);
      return { ok: false, error: message };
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
    let call: grpc.ClientReadableStream<any>;
    try {
      call = client.streamEvents(request, metadata) as grpc.ClientReadableStream<any>;
    } catch (error) {
      const message = describeError(error);
      onError(message);
      return { ok: false, error: message };
    }
    let ended = false;
    const cancel = () => {
      ended = true;
      try {
        call.cancel();
      } catch {
        // ignore
      }
    };
    call.on('data', (raw: any) => {
      try {
        onEvent(normalizeCaptureEvent(raw));
      } catch (error) {
        onError(describeError(error));
      }
    });
    call.on('error', (error: grpc.ServiceError) => {
      if (ended) return;
      ended = true;
      if (this.streamCancel === cancel) this.streamCancel = null;
      onError(error.details || error.message || describeError(error));
    });
    call.on('end', () => {
      if (ended) return;
      ended = true;
      if (this.streamCancel === cancel) this.streamCancel = null;
    });
    this.streamCancel = cancel;
    return { ok: true };
  }

  cancelCapture(): void {
    const cancel = this.streamCancel;
    this.streamCancel = null;
    cancel?.();
  }

  replay(params: ReplayParams): Promise<ReplayResultRow> {
    const request: Record<string, unknown> = {
      exchangeId: params.exchangeId,
      overrideHeaders: (params.headers ?? []).map((header) => ({
        name: header.name,
        value: header.value,
        sensitive: Boolean(header.sensitive),
      })),
      removeHeaders: params.removeHeaders ?? [],
    };
    if (params.method !== undefined) {
      request.overrideMethod = params.method;
    }
    if (params.url !== undefined) {
      request.overrideUrl = params.url;
    }
    if (params.bodyBase64 !== undefined) {
      request.overrideBodyBytes = Buffer.from(params.bodyBase64, 'base64');
    }
    return this.unary('replayExchange', request, normalizeReplayResult);
  }

  exportSession(
    sessionId: string,
  ): Promise<{ blobId: string; size: number }> {
    return this.unary(
      'exportSession',
      { sessionId, format: 'EXPORT_FORMAT_HAR' },
      (raw) => ({
        blobId: String(raw?.blobId ?? ''),
        size: Number(raw?.size ?? 0),
      }),
    );
  }

  importHar(json: string, name = ''): Promise<SessionRow> {
    return this.unary(
      'importHar',
      {
        json: Buffer.from(String(json ?? ''), 'utf8'),
        name: name ?? '',
      },
      normalizeSession,
    );
  }

  getSseEvents(
    exchangeId: string,
    offset = 0,
    limit = 10_000,
  ): Promise<SseEventsResult> {
    return this.unary(
      'getSseEvents',
      { exchangeId, offset, limit },
      (raw) => ({
        events: (raw?.events ?? []).map(normalizeSseEvent),
        total: Number(raw?.total ?? 0),
      }),
    );
  }

  wsFrames(params: {
    exchangeId: string;
    limit?: number;
    query?: string;
  }): Promise<WsFramePageResult> {
    return this.unary(
      'getWebSocketFrames',
      {
        exchangeId: params.exchangeId,
        limit: params.limit ?? 1000,
        query: params.query ?? '',
      },
      (raw) => {
        const frames: WebSocketFrameRow[] = Array.isArray(raw?.frames)
          ? raw.frames.map(normalizeWsFrame)
          : [];
        const advertisedMax = Number(raw?.maxFramePayloadBytes ?? 0);
        return {
          frames,
          matched: Number(raw?.matched ?? frames.length),
          total: Number(raw?.total ?? frames.length),
          live: Boolean(raw?.live),
          maxFramePayloadBytes:
            advertisedMax > 0
              ? advertisedMax
              : DEFAULT_MAX_FRAME_PAYLOAD_BYTES,
        };
      },
    );
  }

  sendWsFrame(params: SendWsFrameParams): Promise<WebSocketFrameRow | null> {
    return this.unary(
      'sendWebSocketFrame',
      {
        exchangeId: params.exchangeId,
        direction: webSocketDirectionValue(Boolean(params.clientToServer)),
        opcode: params.opcode,
        payload: Buffer.from(String(params.payloadBase64 ?? ''), 'base64'),
        fin: params.fin ?? true,
        masked: params.masked ?? false,
      },
      (raw) => (raw?.frame ? normalizeWsFrame(raw.frame) : null),
    );
  }

  sendWsFrames(params: SendWsFramesParams): Promise<WebSocketFrameRow[]> {
    const frames = Array.isArray(params.frames) ? params.frames : [];
    return this.unary(
      'sendWebSocketFrames',
      {
        exchangeId: params.exchangeId,
        direction: webSocketDirectionValue(Boolean(params.clientToServer)),
        frames: frames.map((frame) => ({
          opcode: frame.opcode,
          payload: Buffer.from(String(frame.payloadBase64 ?? ''), 'base64'),
          fin: Boolean(frame.fin),
        })),
      },
      (raw) =>
        Array.isArray(raw?.frames) ? raw.frames.map(normalizeWsFrame) : [],
    );
  }

  // ---------------------------------------------------------------- API client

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

  async deleteApiCollection(id: string): Promise<void> {
    await this.unary('deleteApiCollection', { id }, () => undefined);
  }

  sendApiRequest(document: string, requestId?: string): Promise<ApiSendResponse> {
    return this.unary(
      'sendApiRequest',
      { document },
      normalizeApiSendResponse,
      'capture',
      requestId,
    );
  }

  private nextStreamId(): string {
    this.apiStreamCounter += 1;
    return `api-${this.apiStreamCounter}-${Date.now().toString(36)}`;
  }

  private emitApiStream(streamId: string, event: ApiStreamEventRow): void {
    const listener = this.apiStreamListener;
    if (!listener) return;
    try {
      listener({ streamId, event });
    } catch {
      // A broken IPC consumer must not take down the stream handling.
    }
  }

  private attachApiStream(entry: ApiStreamEntry): void {
    const finish = (error?: unknown) => {
      if (entry.closed) return;
      entry.closed = true;
      if (this.apiStreams.get(entry.id) === entry) {
        this.apiStreams.delete(entry.id);
      }
      if (error) {
        this.emitApiStream(entry.id, apiErrorEvent(describeError(error)));
      }
    };
    entry.call.on('data', (raw: any) => {
      try {
        const event = normalizeApiStreamEvent(raw);
        this.emitApiStream(entry.id, event);
      } catch (error) {
        this.emitApiStream(entry.id, apiErrorEvent(describeError(error)));
      }
    });
    entry.call.on('error', (error: grpc.ServiceError) => {
      const message = error?.details || error?.message || describeError(error);
      finish(new Error(message));
    });
    entry.call.on('end', () => finish());
    entry.call.on('close', () => finish());
  }

  async streamApiRequest(
    document: string,
  ): Promise<{ streamId: string; error?: string }> {
    let client: ProtoClient;
    let metadata: grpc.Metadata;
    try {
      client = this.ensureClients().capture;
      metadata = this.metadata();
    } catch (error) {
      return { streamId: '', error: describeError(error) };
    }
    const streamId = this.nextStreamId();
    let call: grpc.ClientReadableStream<any>;
    try {
      call = client.streamApiRequest(
        { document },
        metadata,
      ) as grpc.ClientReadableStream<any>;
    } catch (error) {
      return { streamId: '', error: describeError(error) };
    }
    const entry: ApiStreamEntry = {
      id: streamId,
      kind: 'server',
      call,
      closed: false,
    };
    this.apiStreams.set(streamId, entry);
    this.attachApiStream(entry);
    return { streamId };
  }

  async bidiApiRequest(
    document: string,
  ): Promise<{ streamId: string; error?: string }> {
    let client: ProtoClient;
    let metadata: grpc.Metadata;
    try {
      client = this.ensureClients().capture;
      metadata = this.metadata();
    } catch (error) {
      return { streamId: '', error: describeError(error) };
    }
    const streamId = this.nextStreamId();
    let call: any;
    try {
      call = client.bidiApiRequest(metadata);
    } catch (error) {
      return { streamId: '', error: describeError(error) };
    }
    const entry: ApiStreamEntry = {
      id: streamId,
      kind: 'bidi',
      call,
      writable: call,
      closed: false,
    };
    this.apiStreams.set(streamId, entry);
    this.attachApiStream(entry);
    try {
      call.write({ kind: 'open', document });
    } catch (error) {
      entry.closed = true;
      this.apiStreams.delete(streamId);
      try {
        call.cancel();
      } catch {
        // ignore
      }
      return { streamId: '', error: describeError(error) };
    }
    return { streamId };
  }

  async sendBidiData(streamId: string, base64: string): Promise<void> {
    const entry = this.apiStreams.get(streamId);
    if (!entry) throw new Error(`Unknown API stream ${streamId}`);
    if (entry.kind !== 'bidi' || !entry.writable) {
      throw new Error(`API stream ${streamId} is not bidirectional`);
    }
    if (entry.closed || entry.inputClosed) {
      throw new Error(`API stream ${streamId} is closed`);
    }
    const data = Buffer.from(String(base64 ?? ''), 'base64');
    await new Promise<void>((resolve, reject) => {
      try {
        entry.writable.write(
          { kind: 'data', data },
          (error?: Error | null) => {
            if (error) reject(error);
            else resolve();
          },
        );
      } catch (error) {
        reject(error);
      }
    });
  }

  async closeBidi(streamId: string): Promise<void> {
    const entry = this.apiStreams.get(streamId);
    if (!entry) return;
    if (entry.kind !== 'bidi' || !entry.writable) {
      throw new Error(`API stream ${streamId} is not bidirectional`);
    }
    if (entry.inputClosed) return;
    entry.inputClosed = true;
    try {
      entry.writable.write({ kind: 'close' });
      entry.writable.end();
    } catch {
      // The stream may have already ended; nothing else to close.
    }
  }

  async cancelStream(streamId: string): Promise<void> {
    const entry = this.apiStreams.get(streamId);
    if (!entry) return;
    entry.closed = true;
    this.apiStreams.delete(streamId);
    try {
      if (entry.kind === 'bidi') {
        try {
          entry.writable?.end?.();
        } catch {
          // ignore
        }
      }
      entry.call?.cancel?.();
    } catch {
      // ignore
    }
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

  async clearApiHistory(): Promise<void> {
    await this.unary('clearApiHistory', {}, () => undefined);
  }

  async clearApiCookies(id: string): Promise<void> {
    await this.unary('clearApiCookies', { id }, () => undefined);
  }

  // ---------------------------------------------------------------- rules / settings / paused

  async getRules(): Promise<string> {
    return this.unary('getRules', {}, (raw) => String(raw?.json ?? ''));
  }

  async setRules(json: string): Promise<string> {
    return this.unary('setRules', { json }, (raw) => String(raw?.json ?? ''));
  }

  async getSettings(): Promise<string> {
    return this.unary('getSettings', {}, (raw) => String(raw?.json ?? ''));
  }

  async setSettings(json: string): Promise<string> {
    return this.unary('setSettings', { json }, (raw) => String(raw?.json ?? ''));
  }

  listPaused(): Promise<PausedRequest[]> {
    return this.unary('listPaused', {}, (raw) =>
      (raw?.requests ?? []).map(normalizePausedRequest),
    );
  }

  async resolvePaused(params: ResolvePausedParams): Promise<void> {
    const request: Record<string, unknown> = {
      id: params.id,
      action: pauseActionValue(Boolean(params.continueRequest)),
      overrideHeaders: (params.headers ?? []).map((header) => ({
        name: header.name,
        value: header.value,
        sensitive: Boolean(header.sensitive),
      })),
    };
    if (params.bodyBase64 !== undefined) {
      request.overrideBody = Buffer.from(params.bodyBase64, 'base64');
    }
    if (params.status !== undefined) {
      request.overrideStatus = params.status;
    }
    await this.unary('resolvePaused', request, () => undefined);
  }

  // ---------------------------------------------------------------- pairing / remote access

  beginPairing(
    deviceName: string,
    deviceKind: string,
  ): Promise<PairingOfferRow> {
    return this.unary(
      'beginPairing',
      { deviceName, deviceKind },
      normalizePairingOffer,
      'pairing',
    );
  }

  listDevices(): Promise<PairedDeviceRow[]> {
    return this.unary(
      'listDevices',
      {},
      (raw) => (raw?.devices ?? []).map(normalizePairedDevice),
      'pairing',
    );
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.unary('revokeDevice', { deviceId }, () => undefined, 'pairing');
  }

  remoteStatus(): Promise<RemoteStatusRow> {
    return this.unary('getRemoteStatus', {}, normalizeRemoteStatus, 'pairing');
  }

  setRemoteAccess(
    enabled: boolean,
    listen?: string,
  ): Promise<RemoteStatusRow> {
    return this.unary(
      'setRemoteAccess',
      { enabled: Boolean(enabled), listen: listen ?? '' },
      normalizeRemoteStatus,
      'pairing',
    );
  }

  // ---------------------------------------------------------------- CA

  getCaCertificate(): Promise<CaCertificateResult> {
    return this.unary('getCaCertificate', {}, (raw) => ({
      pemBase64: toBase64(raw?.pem),
      path: String(raw?.path ?? ''),
    }));
  }
}
