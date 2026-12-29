/**
 * Serializable contract between the Electron main process and the React
 * renderer. Keep this file free of Node/Electron imports so both tsconfigs can
 * compile it.
 */

import type {
  SocketIoTransport,
  SocketIoTransportMode,
  SocketIoVersion,
} from './socketio-protocol';
import type {
  MqttPayloadEncoding,
  MqttProtocolVersion,
  MqttQos,
  MqttUserProperty,
} from './mqtt-protocol';
import type {
  GrpcReflectedMethod,
  GrpcReflectedService,
  GrpcReflectionVersion,
} from './grpc-reflection';
import type {
  RequestlyPackageInstallResult,
  RequestlyPackageResolution,
  RequestlyPackagesState,
} from './requestly-packages';

export type {
  SocketIoTransport,
  SocketIoTransportMode,
  SocketIoVersion,
} from './socketio-protocol';
export type {
  MqttPayloadEncoding,
  MqttProtocolVersion,
  MqttQos,
  MqttUserProperty,
} from './mqtt-protocol';
export type {
  GrpcReflectedMethod,
  GrpcReflectedService,
  GrpcReflectionVersion,
} from './grpc-reflection';
export type {
  RequestlyBundledModule,
  RequestlyBundledPackage,
  RequestlyModuleBundle,
  RequestlyModuleFormat,
  RequestlyPackageInstallResult,
  RequestlyPackageResolution,
  RequestlyPackageStatus,
  RequestlyPackagesState,
  RequestlyResolvedPackage,
  InstalledRequestlyPackage,
} from './requestly-packages';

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
  /** Optional phase timings reported by the capture pipeline. */
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  downloadMs?: number;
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
  /** Version reported by `htk --version` when the binary is known. */
  version?: string;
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
    timing?: {
      dnsMs?: number;
      connectMs?: number;
      tlsMs?: number;
      ttfbMs?: number;
      downloadMs?: number;
    };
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

export interface ApiSendTimings {
  prepareMs: number;
  socketMs: number;
  dnsMs: number;
  tcpMs: number;
  tlsMs: number;
  ttfbMs: number;
  downloadMs: number;
  processMs: number;
}

export interface ApiCertificateInfo {
  cn: string;
  issuerCn: string;
  validUntil: string;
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
  timings?: ApiSendTimings;
  certificate?: ApiCertificateInfo;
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
  /** The htk service program, when it was found. */
  htkPath: string | null;
}


export interface ReplayParams {
  exchangeId: string;
  method?: string;
  url?: string;
  headers?: Header[];
  removeHeaders?: string[];
  bodyBase64?: string;
}

export interface ReplayResultRow {
  exchangeId: string;
  method: string;
  url: string;
  status: number;
  durationMs: number;
  startedAtUnixMs: number;
  requestHeaders: Header[];
  responseHeaders: Header[];
  trailers: Header[];
  redirectCount: number;
  requestBody: BlobRef | null;
  responseBody: BlobRef | null;
}

export interface WebSocketFrameRow {
  sequence: number;
  clientToServer: boolean;
  opcode: number;
  length: number;
  timestampMs: number;
  previewBase64: string;
  truncated: boolean;
  payloadBlobId: string;
  payloadTruncated: boolean;
  payloadSize: number;
  messageFirstSequence: number;
  messageBytes: number;
  reassembled: boolean;
  payloadHexTruncated: boolean;
  injected: boolean;
}

export interface WsFramePageResult {
  frames: WebSocketFrameRow[];
  matched: number;
  total: number;
  live: boolean;
  maxFramePayloadBytes: number;
}

export interface SseEventRow {
  exchangeId: string;
  sequence: number;
  event: string;
  id: string;
  retry?: number;
  dataPreviewBase64: string;
  dataBlobId: string;
  dataSize: number;
  dataBytes: number;
  truncated: boolean;
  timestampMs: number;
  dataBase64: string;
}

export interface SseEventsResult {
  events: SseEventRow[];
  total: number;
}

export interface ApiStreamEventRow {
  kind: string;
  status: number;
  headers: Header[];
  dataBase64: string;
  trailers: Header[];
  durationMs: number;
  finalUrl: string;
  redirectCount: number;
  protocol: string;
  error: string;
}

export interface ApiStreamEnvelope {
  streamId: string;
  event: ApiStreamEventRow;
}

export interface StreamHttpStartParams {
  url: string;
  method: string;
  headers: Header[];
  bodyBase64?: string;
  timeoutMs?: number;
  verifyTls?: boolean;
  label?: string;
}

export type StreamHttpRoute = 'proxy' | 'direct';

export interface StreamHttpStartResult {
  streamId: string;
  route: StreamHttpRoute;
  fallbackReason?: string;
  error?: string;
}

export interface StreamHttpEventRow {
  streamId: string;
  kind: 'headers' | 'data' | 'trailers' | 'end' | 'error' | 'cancelled';
  status?: number;
  headers?: Header[];
  dataBase64?: string;
  trailers?: Header[];
  error?: string;
  exchangeId?: string;
  route?: StreamHttpRoute;
  fallbackReason?: string;
  timestampMs: number;
}

export interface GrpcReflectionParams {
  /** `https://host:port/pkg.Service/Method` or a bare `host:port` target. */
  target: string;
  /** Applies to bare host:port targets; an http(s):// scheme in the URL wins. */
  tls?: boolean;
  metadata?: Record<string, string>;
  timeoutMs?: number;
  /** Verify the server certificate chain/hostname (default true). */
  verifyTls?: boolean;
  /** Override the TLS SNI/hostname used for verification (e.g. localhost). */
  serverName?: string;
  /** Custom root CA as PEM text or as a local file path. */
  rootCertPem?: string;
  rootCertPath?: string;
  /** Client certificate (mTLS) as PEM text or local file path. */
  clientCertPem?: string;
  clientCertPath?: string;
  /** Client private key (mTLS) as PEM text or local file path. */
  clientKeyPem?: string;
  clientKeyPath?: string;
}

export interface GrpcReflectionResult {
  target: string;
  secure: boolean;
  reflectionVersion: GrpcReflectionVersion;
  files: string[];
  protoSource: string;
  services: GrpcReflectedService[];
}

export interface PairingOfferRow {
  pairingId: string;
  code: string;
  expiresAtUnixMs: number;
  hostCertificateFingerprintBase64: string;
  host: string;
  port: number;
  hostCertificateBase64: string;
}

export interface PairedDeviceRow {
  id: string;
  name: string;
  kind: string;
  createdAtUnixMs: number;
  lastSeenUnixMs: number;
}

export interface RemoteStatusRow {
  enabled: boolean;
  listen: string;
  certificateFingerprintBase64: string;
  certificateBase64: string;
  pairedDevices: number;
  error: string;
}

export interface CaCertificateResult {
  pemBase64: string;
  path: string;
}

export type DesktopTheme = 'system' | 'dark' | 'light';

export interface DesktopSettings {
  theme: DesktopTheme;
  launchAtLogin: boolean;
  menuBarMode: boolean;
  closeToTray: boolean;
}

export type ShellAction =
  | 'pause'
  | 'resume'
  | 'toggleProxy'
  | 'openWindow'
  | 'quit';

export interface TrayStatus {
  recording: boolean;
  pausedCount: number;
  systemProxy: boolean;
}

export interface SystemStatus {
  platform: string;
  proxyEnabled: boolean;
  proxyHost: string;
  proxyPort: number;
  proxyService: string;
  caPath: string;
  caTrusted: boolean;
  detail: string;
}

export interface SystemActionResult {
  ok: boolean;
  message: string;
  status?: SystemStatus;
}

export interface AndroidDevice {
  serial: string;
  name: string;
  /** The virtual device's id; empty for phones. */
  avd: string;
  /** Android version, such as "14"; empty when unknown. */
  release: string;
  emulator: boolean;
  /** `interrupted`: the proxy is still set but the device restarted. */
  state: 'ready' | 'capturing' | 'interrupted' | 'unavailable';
  detail: string;
}

/** A virtual device set up on this computer that isn't running. */
export interface AndroidEmulator {
  id: string;
  name: string;
  release: string;
  /** Play Store images refuse the root access capture needs. */
  playStore: boolean;
  starting: boolean;
}

export interface AndroidDeviceList {
  adbFound: boolean;
  /** Whether Android's emulator is installed. */
  emulatorFound: boolean;
  devices: AndroidDevice[];
  emulators: AndroidEmulator[];
  error: string;
}

export interface AndroidActionResult {
  ok: boolean;
  message: string;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export interface PickedFile {
  path: string;
  name: string;
  base64: string;
}

export interface HttpRequestParams {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
  timeoutMs?: number;
  /** Caller-generated id used with `http.cancel()` to abort this request. */
  requestId?: string;
}

export interface HttpResponseData {
  status: number;
  headers: Header[];
  bodyBase64: string;
  error: string;
}

export interface OAuthLoopbackParams {
  /** Caller-generated flow id used to cancel the pending authorization. */
  flowId: string;
  /** Authorization URL built by the renderer (state/PKCE included). */
  authorizationUrl: string;
  /** Expected CSRF state; callbacks with any other state are rejected. */
  state: string;
  responseType?: 'code' | 'token';
  timeoutMs?: number;
  /**
   * Exact configured callback URL. Empty/omitted uses a random localhost
   * loopback port; http loopback URLs bind that exact port/path; custom URI
   * schemes wait for an OS deep link.
   */
  redirectUri?: string;
}

export interface OAuthLoopbackResult {
  state: string;
  redirectUri: string;
  code?: string;
  accessToken?: string;
  tokenType?: string;
  expiresIn?: number;
  scope?: string;
}

export interface SendWsFrameParams {
  exchangeId: string;
  clientToServer: boolean;
  opcode: number;
  payloadBase64: string;
  fin?: boolean;
  masked?: boolean;
}

export interface SendWsFramesParams {
  exchangeId: string;
  clientToServer: boolean;
  frames: { opcode: number; payloadBase64: string; fin: boolean }[];
}

export interface WebSocketConnectParams {
  url: string;
  headers?: Header[];
  subprotocols?: string[];
  timeoutMs?: number;
  verifyTls?: boolean;
}

export interface WebSocketConnectResult {
  connectionId: string;
  url: string;
  status: number;
  responseHeaders: Header[];
  subprotocol: string;
  /** Whether the upgrade went through the daemon proxy or connected directly. */
  route: 'proxy' | 'direct';
  /** Daemon proxy address when route is `proxy`. */
  proxyHost?: string;
  proxyPort?: number;
  /** Captured handshake exchange id when routed through the daemon proxy. */
  exchangeId?: string;
  /** Why a direct connection was used instead of the daemon proxy. */
  fallbackReason?: string;
}

export interface WebSocketSendParams {
  connectionId: string;
  kind: 'text' | 'binary';
  /** UTF-8 text for `text`, base64 bytes for `binary`. */
  payload: string;
}

export type WebSocketEventKind =
  | 'message'
  | 'sent'
  | 'control'
  | 'close'
  | 'error';

export interface WebSocketEventRow {
  connectionId: string;
  kind: WebSocketEventKind;
  timestampMs: number;
  direction?: 'in' | 'out';
  opcode?: number;
  /** Present for text data messages and UTF-8 control payloads. */
  text?: string;
  /** Present for binary data messages and control payloads. */
  payloadBase64?: string;
  size?: number;
  code?: number;
  reason?: string;
  error?: string;
}

export interface SocketIoConnectParams {
  /** http(s):// or ws(s):// server URL. `/socket.io/` is appended when the path is empty. */
  url: string;
  headers?: Header[];
  /** Namespaces to connect to. Defaults to the root namespace `/`. */
  namespaces?: string[];
  /** JSON object sent as the Socket.IO CONNECT auth payload. */
  auth?: string;
  version?: SocketIoVersion;
  /** `auto` tries WebSocket then falls back to HTTP polling and upgrades when available. */
  transport?: SocketIoTransportMode;
  /** Retry unexpected disconnects with exponential backoff. */
  reconnect?: boolean;
  reconnectMaxAttempts?: number;
  timeoutMs?: number;
  verifyTls?: boolean;
}

export interface SocketIoConnectResult {
  connectionId: string;
  url: string;
  version: SocketIoVersion;
  engineVersion: 3 | 4;
  sid: string;
  namespaces: string[];
  pingInterval: number;
  pingTimeout: number;
  maxPayload: number | null;
  upgrades: string[];
  responseHeaders: Header[];
  requestedTransport: SocketIoTransportMode;
  transport: SocketIoTransport;
  /** Whether the connection went through the daemon proxy or connected directly. */
  route: 'proxy' | 'direct';
  proxyHost?: string;
  proxyPort?: number;
  /** Captured handshake/current exchange id when routed through the daemon proxy. */
  exchangeId?: string;
  fallbackReason?: string;
  /** True once a polling connection upgraded to WebSocket. */
  upgraded?: boolean;
  /** Last upgrade failure while polling remains active. */
  upgradeError?: string;
  reconnect: boolean;
  reconnectMaxAttempts: number;
}

export interface SocketIoEmitParams {
  connectionId: string;
  namespace?: string;
  event: string;
  /** JSON array of event arguments, e.g. `["hello", {"n": 1}]`. */
  argsJson: string;
  /** Base64 encoded binary arguments; appended unless argsJson uses placeholders. */
  binaryAttachments?: string[];
  /** Assign and send an ack id; the matching ACK arrives as an event row. */
  ack?: boolean;
}

export interface SocketIoAckParams {
  connectionId: string;
  namespace?: string;
  ackId: number;
  /** JSON array of ack arguments. */
  argsJson: string;
  /** Base64 encoded binary arguments; appended unless argsJson uses placeholders. */
  binaryAttachments?: string[];
}

export type SocketIoEventKind =
  | 'event'
  | 'ack'
  | 'connect'
  | 'disconnect'
  | 'ping'
  | 'pong'
  | 'transport'
  | 'reconnecting'
  | 'error'
  | 'close';

export interface SocketIoEventRow {
  connectionId: string;
  kind: SocketIoEventKind;
  timestampMs: number;
  direction?: 'in' | 'out';
  namespace?: string;
  event?: string;
  argsJson?: string;
  ackId?: number;
  text?: string;
  size?: number;
  code?: number;
  reason?: string;
  error?: string;
  /** True when the event/ack carried Socket.IO binary attachments. */
  binary?: boolean;
  /** Number of binary attachments carried by the event/ack. */
  attachments?: number;
  transport?: SocketIoTransport;
  exchangeId?: string;
  /** Latest handshake snapshot, attached to connect/transport rows. */
  handshake?: SocketIoConnectResult;
  /** Reconnect metadata for `reconnecting` rows. */
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  nextRetryAtMs?: number;
}

export interface MqttWillPropertiesParams {
  willDelayInterval?: number;
  payloadFormatIndicator?: 0 | 1;
  messageExpiryInterval?: number;
  contentType?: string;
  responseTopic?: string;
  correlationData?: string;
  userProperties?: MqttUserProperty[];
}

export interface MqttWillParams {
  topic: string;
  /** Payload text, base64 or hex according to payloadEncoding (default text). */
  payload: string;
  payloadEncoding?: MqttPayloadEncoding;
  qos: MqttQos;
  retain: boolean;
  properties?: MqttWillPropertiesParams;
}

export interface MqttConnectParams {
  /** mqtt://, mqtts://, ws:// or wss:// broker URL. */
  url: string;
  /** Optional HTTP upgrade headers for ws:// and wss:// broker URLs. */
  headers?: Header[];
  clientId?: string;
  username?: string;
  password?: string;
  /** Keepalive in seconds (0 disables PINGREQ). */
  keepalive?: number;
  /** 4 = MQTT 3.1.1 (default), 5 = MQTT 5.0. */
  protocolVersion?: MqttProtocolVersion;
  /** Clean session (3.1.1) / clean start (5.0). */
  cleanSession?: boolean;
  /** MQTT 5 session expiry interval in seconds. */
  sessionExpiryInterval?: number;
  /** MQTT 5 receive maximum (1..65535). */
  receiveMaximum?: number;
  /** MQTT 5 maximum packet size in bytes (0/undefined leaves the default). */
  maximumPacketSize?: number;
  /** MQTT 5 topic alias maximum. */
  topicAliasMaximum?: number;
  requestResponseInformation?: boolean;
  requestProblemInformation?: boolean;
  userProperties?: MqttUserProperty[];
  authenticationMethod?: string;
  /** Optional base64-encoded authentication data. */
  authenticationData?: string;
  will?: MqttWillParams;
  timeoutMs?: number;
  verifyTls?: boolean;
}

export type MqttTransportScheme = 'mqtt' | 'mqtts' | 'ws' | 'wss';

export interface MqttConnectResult {
  connectionId: string;
  url: string;
  scheme: MqttTransportScheme;
  clientId: string;
  sessionPresent: boolean;
  keepalive: number;
  protocolVersion: MqttProtocolVersion;
  /** Whether the connection went through the daemon proxy or connected directly. */
  route: 'proxy' | 'direct';
  /** Daemon proxy address when route is `proxy`. */
  proxyHost?: string;
  proxyPort?: number;
  /** Captured exchange id when the proxy captured the connection (WebSocket upgrade or raw MQTT/MQTTS tunnel). */
  exchangeId?: string;
  /** True when an exchange id is available for "View in session". */
  captured?: boolean;
  /** Why a direct connection was used instead of the daemon proxy. */
  fallbackReason?: string;
  /** Whether a will was configured for this connection. */
  willConfigured?: boolean;
  /** MQTT 5 enhanced authentication method negotiated on this connection. */
  authenticationMethod?: string;
}

export interface MqttSubscriptionRequest {
  topic: string;
  qos: MqttQos;
  noLocal?: boolean;
  retainAsPublished?: boolean;
  retainHandling?: 0 | 1 | 2;
}

export interface MqttSubscribeParams {
  connectionId: string;
  subscriptions: MqttSubscriptionRequest[];
  subscriptionIdentifier?: number;
  userProperties?: MqttUserProperty[];
}

export interface MqttSubackRow {
  topic: string;
  qos: MqttQos;
  granted: boolean;
  code: number;
  reason?: string;
}

export interface MqttUnsubscribeParams {
  connectionId: string;
  topics: string[];
  userProperties?: MqttUserProperty[];
}

export interface MqttUnsubackRow {
  topic: string;
  success: boolean;
  code: number;
  reason?: string;
}

export interface MqttPublishParams {
  connectionId: string;
  topic: string;
  /** Payload text, base64 or hex according to payloadEncoding (default text). */
  payload: string;
  payloadEncoding?: MqttPayloadEncoding;
  qos: MqttQos;
  retain: boolean;
  dup?: boolean;
  payloadFormatIndicator?: 0 | 1;
  messageExpiryInterval?: number;
  contentType?: string;
  responseTopic?: string;
  /** Correlation data text (UTF-8, or base64 when correlationDataEncoding is base64). */
  correlationData?: string;
  correlationDataEncoding?: MqttPayloadEncoding;
  userProperties?: MqttUserProperty[];
  topicAlias?: number;
}

export interface MqttPublishResult {
  packetId?: number;
}

export type MqttEventKind =
  | 'message'
  | 'sent'
  | 'control'
  | 'connect'
  | 'close'
  | 'error';

export interface MqttEventRow {
  connectionId: string;
  kind: MqttEventKind;
  timestampMs: number;
  direction?: 'in' | 'out';
  topic?: string;
  /** Lossy UTF-8 text payload for publish/sent/received messages. */
  payload?: string;
  /** Exact payload bytes (base64) for safe binary rendering. */
  payloadBase64?: string;
  /** `binary` when the payload is not valid UTF-8 text. */
  payloadFormat?: 'text' | 'binary';
  qos?: number;
  retain?: boolean;
  dup?: boolean;
  packetId?: number;
  text?: string;
  size?: number;
  code?: number;
  reason?: string;
  error?: string;
  sessionPresent?: boolean;
  /** Rendered MQTT 5 property summary (user properties, expiry, content type, ...). */
  propertiesText?: string;
  /** Whether this publish was replayed from a persisted session after reconnect. */
  replayed?: boolean;
  /** MQTT 5 enhanced authentication challenge id, when the server must be answered. */
  authChallengeId?: string;
  authState?: 'challenge' | 'response' | 'success' | 'reauthenticate' | 'error';
  authPhase?: 'connect' | 'reauthenticate';
  authStep?: number;
  authMethod?: string;
  /** Base64-encoded MQTT Authentication Data (challenge or response). */
  authDataBase64?: string;
}

export interface MqttAuthResponseParams {
  connectionId: string;
  challengeId: string;
  /** Base64-encoded response Authentication Data. Omit when cancelling. */
  dataBase64?: string;
  /** Decline the challenge and fail the pending connection/authentication. */
  cancel?: boolean;
}

export interface MqttReauthenticateParams {
  connectionId: string;
}

/** The object exposed as `window.htk` by `electron/preload.ts`. */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface HtkBridge {
  app: {
    info(): Promise<AppInfo>;
    openExternal(url: string): Promise<void>;
  };
  storage: {
    /** Reads a UTF-8 document from ~/.htk/<name>; null when absent. */
    read(name: string): Promise<string | null>;
    /** Atomically writes a UTF-8 document under ~/.htk/<name>. */
    write(name: string, text: string): Promise<void>;
    remove(name: string): Promise<void>;
  };
  secrets: {
    get(name: string): Promise<string | null>;
    set(name: string, value: string): Promise<void>;
    delete(name: string): Promise<void>;
  };
  dialogs: {
    openFile(filters?: FileFilter[]): Promise<PickedFile | null>;
    saveFile(defaultName: string, base64: string): Promise<string | null>;
    saveText(defaultName: string, text: string): Promise<string | null>;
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
    replay(params: ReplayParams): Promise<ReplayResultRow>;
    exportSession(sessionId: string): Promise<{ blobId: string; size: number }>;
    importHar(json: string, name?: string): Promise<SessionRow>;
    getSseEvents(exchangeId: string, offset?: number, limit?: number): Promise<SseEventsResult>;
    wsFrames(params: { exchangeId: string; limit?: number; query?: string }): Promise<WsFramePageResult>;
    sendWsFrame(params: SendWsFrameParams): Promise<WebSocketFrameRow | null>;
    sendWsFrames(params: SendWsFramesParams): Promise<WebSocketFrameRow[]>;
  };
  sessions: {
    list(limit?: number): Promise<SessionRow[]>;
    start(name?: string): Promise<SessionRow>;
    pause(): Promise<SessionRow>;
    resume(): Promise<SessionRow>;
    stop(sessionId?: string): Promise<SessionRow>;
    rename(sessionId: string, name: string): Promise<SessionRow>;
    delete(sessionId: string): Promise<void>;
  };
  api: {
    listCollections(): Promise<ApiCollectionDocument[]>;
    saveCollection(document: ApiCollectionDocument): Promise<ApiCollectionDocument>;
    deleteCollection(id: string): Promise<void>;
    sendRequest(document: string, requestId?: string): Promise<ApiSendResponse>;
    reflectGrpcSchema(params: GrpcReflectionParams): Promise<GrpcReflectionResult>;
    cancelRequest?(requestId: string): Promise<void>;
    streamApiRequest(document: string): Promise<{ streamId: string; error?: string }>;
    bidiApiRequest(document: string): Promise<{ streamId: string; error?: string }>;
    sendBidiData(streamId: string, base64: string): Promise<void>;
    closeBidi(streamId: string): Promise<void>;
    cancelStream(streamId: string): Promise<void>;
    onStreamEvent(callback: (envelope: ApiStreamEnvelope) => void): () => void;
    listHistory(offset?: number, limit?: number): Promise<ApiHistoryPage>;
    clearHistory(): Promise<void>;
    clearCookies(id: string): Promise<void>;
  };
  rules: {
    get(): Promise<string>;
    set(json: string): Promise<string>;
  };
  settings: {
    get(): Promise<string>;
    set(json: string): Promise<string>;
  };
  paused: {
    list(): Promise<PausedRequest[]>;
    resolve(params: ResolvePausedParams): Promise<void>;
  };
  devices: {
    beginPairing(deviceName: string, deviceKind: string): Promise<PairingOfferRow>;
    listDevices(): Promise<PairedDeviceRow[]>;
    revokeDevice(deviceId: string): Promise<void>;
    remoteStatus(): Promise<RemoteStatusRow>;
    setRemoteAccess(enabled: boolean, listen?: string): Promise<RemoteStatusRow>;
  };
  ca: {
    getCertificate(): Promise<CaCertificateResult>;
  };
  http: {
    request(params: HttpRequestParams): Promise<HttpResponseData>;
    cancel?(requestId: string): Promise<void>;
  };
  httpStream: {
    start(params: StreamHttpStartParams): Promise<StreamHttpStartResult>;
    cancel(streamId: string): Promise<void>;
    onEvent(callback: (event: StreamHttpEventRow) => void): () => void;
  };
  oauth: {
    /**
     * Start an interactive OAuth callback: a loopback HTTP server (random or
     * exact configured callback URL) or a custom-scheme deep-link wait.
     */
    authorizeLoopback(params: OAuthLoopbackParams): Promise<OAuthLoopbackResult>;
    /** Cancel a pending interactive authorization and clean up its listener. */
    cancelLoopback(flowId: string): Promise<void>;
  };
  websocket: {
    connect(params: WebSocketConnectParams): Promise<WebSocketConnectResult>;
    send(params: WebSocketSendParams): Promise<void>;
    close(connectionId: string): Promise<void>;
    onEvent(callback: (event: WebSocketEventRow) => void): () => void;
  };
  socketio: {
    connect(params: SocketIoConnectParams): Promise<SocketIoConnectResult>;
    emit(params: SocketIoEmitParams): Promise<void>;
    ack(params: SocketIoAckParams): Promise<void>;
    close(connectionId: string): Promise<void>;
    onEvent(callback: (event: SocketIoEventRow) => void): () => void;
  };
  mqtt: {
    connect(params: MqttConnectParams): Promise<MqttConnectResult>;
    subscribe(params: MqttSubscribeParams): Promise<MqttSubackRow[]>;
    unsubscribe(params: MqttUnsubscribeParams): Promise<MqttUnsubackRow[]>;
    publish(params: MqttPublishParams): Promise<MqttPublishResult>;
    ping(connectionId: string): Promise<void>;
    close(connectionId: string): Promise<void>;
    respondAuth(params: MqttAuthResponseParams): Promise<void>;
    reauthenticate(params: MqttReauthenticateParams): Promise<void>;
    onEvent(callback: (event: MqttEventRow) => void): () => void;
  };
  aws: {
    credentials(profile: string): Promise<AwsCredentials | null>;
  };
  requestlyPackages: {
    state(): Promise<RequestlyPackagesState>;
    resolve(specifiers: string[]): Promise<RequestlyPackageResolution>;
    install(specifiers: string[], consent: boolean): Promise<RequestlyPackageInstallResult>;
    remove(name: string): Promise<RequestlyPackageInstallResult>;
    addDirectory(directory: string): Promise<RequestlyPackagesState>;
    removeDirectory(directory: string): Promise<RequestlyPackagesState>;
  };
  desktop: {
    getSettings(): Promise<DesktopSettings>;
    setSettings(patch: Partial<DesktopSettings>): Promise<DesktopSettings>;
    onAction(callback: (action: ShellAction) => void): () => void;
    updateTray(status: TrayStatus): Promise<void>;
  };
  system: {
    status(caPath?: string): Promise<SystemStatus>;
    setProxy(enabled: boolean, host: string, port: number): Promise<SystemActionResult>;
    setCaTrust(trusted: boolean, caPath: string): Promise<SystemActionResult>;
  };
  /** Emulators and rooted devices, reached over adb. */
  android: {
    list(): Promise<AndroidDeviceList>;
    start(serial: string, proxyPort: number, caPath: string): Promise<AndroidActionResult>;
    stop(serial: string, caPath: string): Promise<AndroidActionResult>;
    startEmulator(id: string): Promise<AndroidActionResult>;
  };
  window: {
    isMaximized(): Promise<boolean>;
    minimize(): void;
    toggleMaximize(): void;
    close(): void;
    /** Names of collections with unsaved edits, for the warning before closing. */
    setUnsaved?(names: string[]): void;
  };
}
