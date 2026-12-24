/**
 * Serializable contract between the Electron main process and the React
 * renderer. Keep this file free of Node/Electron imports so both tsconfigs can
 * compile it.
 */

export type ThemePreference = 'system' | 'dark' | 'light';

export interface Header {
  name: string;
  value: string;
  sensitive?: boolean;
}

export interface BlobRef {
  blobId: string;
  size: number;
  compression?: string;
}

export interface ExchangeRow {
  id: string;
  startedAtUnixMs: number;
  method: string;
  url: string;
  status: number;
  durationMs: number;
  requestBodyBytes: number;
  responseBodyBytes: number;
  tls: boolean;
  requestHeaders: Header[];
  responseHeaders: Header[];
  requestBody: BlobRef | null;
  responseBody: BlobRef | null;
  httpVersion: string;
  trailers: Header[];
  requestTrailers: Header[];
  parentExchangeId: string;
}

export interface SessionsResponse {
  sessions: SessionRow[];
}

export interface SessionRow {
  id: string;
  name: string;
  startedAtUnixMs: number;
  endedAtUnixMs: number;
  state: 'recording' | 'paused' | 'closed' | string;
  requestCount: number;
  bytesCaptured: number;
  captureFile: string;
}

export interface DaemonStatus {
  proxyHost: string;
  proxyPort: number;
  caPath: string;
  storePath: string;
  h3Address: string;
}

export interface DaemonState {
  phase: 'idle' | 'starting' | 'connected' | 'failed' | 'stopped';
  owned: boolean;
  host: string;
  port: number;
  message: string;
  pid?: number;
  binaryPath?: string;
  logPath: string;
  status?: DaemonStatus;
  error?: string;
}

export type CaptureEvent = {
  sessionId: string;
  sequence: number;
  started?: {
    exchangeId: string;
    startedAtUnixMs: number;
    method: string;
    url: string;
    httpVersion: string;
    tls: boolean;
    clientAddress: string;
    parentExchangeId: string;
  };
  headers?: {
    exchangeId: string;
    statusCode: number;
    requestHeaders: Header[];
    responseHeaders: Header[];
  };
  completed?: {
    exchangeId: string;
    endedAtUnixMs: number;
    statusCode: number;
    responseBodyBytes: number;
    requestBody?: BlobRef | null;
    responseBody?: BlobRef | null;
    trailers?: Header[];
    requestTrailers?: Header[];
  };
  failed?: {
    exchangeId: string;
    code: string;
    message: string;
  };
  stats?: {
    totalRequests: number;
    totalBytes: number;
    activeConnections: number;
    droppedEvents: number;
  };
};

export interface SearchExchangesParams {
  query?: string;
  sessionId?: string;
  limit?: number;
  offset?: number;
  method?: string;
  statusClass?: number;
  hostContains?: string;
  protocol?: string;
}

export interface ExchangesPage {
  exchanges: ExchangeRow[];
  total: number;
}

export interface SessionExchangesParams {
  sessionId: string;
  limit?: number;
  offset?: number;
}

export interface StreamEventsParams {
  sessionId?: string;
  filter?: {
    includeHosts?: string[];
    excludeHosts?: string[];
    methods?: string[];
    statusClasses?: number[];
    text?: string;
  };
}

export interface ApiCollectionDocument {
  id: string;
  name: string;
  document: string;
  updatedAtUnixMs: number;
}

export interface ApiSendResponse {
  status: number;
  headers: Header[];
  bodyBase64: string;
  trailers: Header[];
  durationMs: number;
  finalUrl: string;
  redirectCount: number;
  protocol: string;
  error: string;
  redirectSetCookies: Header[];
}

export interface ApiHistoryEntry {
  id: string;
  method: string;
  url: string;
  status: number;
  durationMs: number;
  startedAtUnixMs: number;
  requestDocument: string;
}

export interface ApiHistoryPage {
  entries: ApiHistoryEntry[];
  total: number;
}

export interface PausedRequest {
  id: string;
  method: string;
  url: string;
  headers: Header[];
  bodyBase64: string;
  bodyBytes: number;
  bodyTruncated: boolean;
  ruleName: string;
  pausedAtUnixMs: number;
  direction: 'request' | 'response' | string;
  status: number;
  bodyLimitBytes: number;
}

export interface ResolvePausedParams {
  id: string;
  continueRequest: boolean;
  headers?: Header[];
  bodyBase64?: string;
  status?: number;
}

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  electron: string;
  chrome: string;
  node: string;
  isPackaged: boolean;
  dataDirectory: string;
}

/** The object exposed as `window.htk` by `electron/preload.ts`. */
export interface HtkBridge {
  app: {
    info(): Promise<AppInfo>;
  };
  daemon: {
    state(): Promise<DaemonState>;
    ensureRunning(): Promise<DaemonState>;
    restart(): Promise<DaemonState>;
    onState(callback: (state: DaemonState) => void): () => void;
  };
  capture: {
    search(params: SearchExchangesParams): Promise<ExchangesPage>;
    sessionExchanges(params: SessionExchangesParams): Promise<ExchangesPage>;
    blob(blobId: string, offset?: number, length?: number): Promise<{ base64: string; size: number }>;
    subscribe(params: StreamEventsParams): Promise<{ ok: boolean; error?: string }>;
    unsubscribe(): Promise<void>;
    onEvent(callback: (event: CaptureEvent) => void): () => void;
    onStreamError(callback: (message: string) => void): () => void;
  };
  sessions: {
    list(limit?: number): Promise<SessionRow[]>;
    start(name?: string): Promise<SessionRow>;
    pause(): Promise<SessionRow>;
    resume(): Promise<SessionRow>;
    stop(sessionId?: string): Promise<SessionRow>;
  };
  api: {
    listCollections(): Promise<ApiCollectionDocument[]>;
    saveCollection(document: ApiCollectionDocument): Promise<ApiCollectionDocument>;
    sendRequest(document: string): Promise<ApiSendResponse>;
    listHistory(offset?: number, limit?: number): Promise<ApiHistoryPage>;
  };
  rules: {
    get(): Promise<string>;
    set(json: string): Promise<string>;
  };
  paused: {
    list(): Promise<PausedRequest[]>;
    resolve(params: ResolvePausedParams): Promise<void>;
  };
  window: {
    isMaximized(): Promise<boolean>;
    minimize(): void;
    toggleMaximize(): void;
    close(): void;
  };
}
