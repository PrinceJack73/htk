import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApiCollectionDocument,
  ApiStreamEnvelope,
  CaptureEvent,
  DaemonState,
  DesktopSettings,
  FileFilter,
  GrpcReflectionParams,
  HtkBridge,
  HttpRequestParams,
  MqttAuthResponseParams,
  MqttConnectParams,
  MqttPublishParams,
  MqttReauthenticateParams,
  MqttSubscribeParams,
  MqttUnsubscribeParams,
  OAuthLoopbackParams,
  ReplayParams,
  ResolvePausedParams,
  SearchExchangesParams,
  SendWsFrameParams,
  SendWsFramesParams,
  SessionExchangesParams,
  ShellAction,
  SocketIoAckParams,
  SocketIoConnectParams,
  SocketIoEmitParams,
  StreamEventsParams,
  StreamHttpEventRow,
  StreamHttpStartParams,
  TrayStatus,
  MqttEventRow,
  SocketIoEventRow,
  WebSocketConnectParams,
  WebSocketEventRow,
  WebSocketSendParams,
} from '../shared/contract';

function subscription<T>(channel: string, callback: (value: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const bridge: HtkBridge = {
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),
  },
  storage: {
    read: (name: string) => ipcRenderer.invoke('storage:read', name),
    write: (name: string, text: string) =>
      ipcRenderer.invoke('storage:write', name, text),
    remove: (name: string) => ipcRenderer.invoke('storage:remove', name),
  },
  secrets: {
    get: (name: string) => ipcRenderer.invoke('secrets:get', name),
    set: (name: string, value: string) =>
      ipcRenderer.invoke('secrets:set', name, value),
    delete: (name: string) => ipcRenderer.invoke('secrets:delete', name),
  },
  dialogs: {
    openFile: (filters?: FileFilter[]) =>
      ipcRenderer.invoke('dialogs:openFile', filters),
    saveFile: (defaultName: string, base64: string) =>
      ipcRenderer.invoke('dialogs:saveFile', defaultName, base64),
    saveText: (defaultName: string, text: string) =>
      ipcRenderer.invoke('dialogs:saveText', defaultName, text),
  },
  daemon: {
    state: () => ipcRenderer.invoke('daemon:state'),
    ensureRunning: () => ipcRenderer.invoke('daemon:ensure'),
    restart: () => ipcRenderer.invoke('daemon:restart'),
    onState: (callback: (state: DaemonState) => void) =>
      subscription('daemon:state', callback),
  },
  capture: {
    search: (params: SearchExchangesParams) =>
      ipcRenderer.invoke('capture:search', params),
    sessionExchanges: (params: SessionExchangesParams) =>
      ipcRenderer.invoke('capture:sessionExchanges', params),
    blob: (blobId: string, offset = 0, length = 0) =>
      ipcRenderer.invoke('capture:blob', { blobId, offset, length }),
    subscribe: (params: StreamEventsParams) =>
      ipcRenderer.invoke('capture:subscribe', params),
    unsubscribe: () => ipcRenderer.invoke('capture:unsubscribe'),
    onEvent: (callback: (event: CaptureEvent) => void) =>
      subscription('capture:event', callback),
    onStreamError: (callback: (message: string) => void) =>
      subscription('capture:stream-error', callback),
    replay: (params: ReplayParams) =>
      ipcRenderer.invoke('capture:replay', params),
    exportSession: (sessionId: string) =>
      ipcRenderer.invoke('capture:exportSession', sessionId),
    importHar: (json: string, name?: string) =>
      ipcRenderer.invoke('capture:importHar', json, name),
    getSseEvents: (exchangeId: string, offset = 0, limit = 10_000) =>
      ipcRenderer.invoke('capture:getSseEvents', exchangeId, offset, limit),
    wsFrames: (params: { exchangeId: string; limit?: number; query?: string }) =>
      ipcRenderer.invoke('capture:wsFrames', params),
    sendWsFrame: (params: SendWsFrameParams) =>
      ipcRenderer.invoke('capture:sendWsFrame', params),
    sendWsFrames: (params: SendWsFramesParams) =>
      ipcRenderer.invoke('capture:sendWsFrames', params),
  },
  sessions: {
    list: (limit = 30) => ipcRenderer.invoke('sessions:list', limit),
    start: (name = 'desktop') => ipcRenderer.invoke('sessions:start', name),
    pause: () => ipcRenderer.invoke('sessions:pause'),
    resume: () => ipcRenderer.invoke('sessions:resume'),
    stop: (sessionId = '') => ipcRenderer.invoke('sessions:stop', sessionId),
    rename: (sessionId: string, name: string) =>
      ipcRenderer.invoke('sessions:rename', sessionId, name),
    delete: (sessionId: string) =>
      ipcRenderer.invoke('sessions:delete', sessionId),
  },
  api: {
    listCollections: () => ipcRenderer.invoke('api:listCollections'),
    saveCollection: (document: ApiCollectionDocument) =>
      ipcRenderer.invoke('api:saveCollection', document),
    deleteCollection: (id: string) =>
      ipcRenderer.invoke('api:deleteCollection', id),
    sendRequest: (document: string, requestId?: string) =>
      ipcRenderer.invoke('api:sendRequest', document, requestId),
    reflectGrpcSchema: (params: GrpcReflectionParams) =>
      ipcRenderer.invoke('api:reflectGrpcSchema', params),
    cancelRequest: (requestId: string) =>
      ipcRenderer.invoke('api:cancelRequest', requestId),
    streamApiRequest: (document: string) =>
      ipcRenderer.invoke('api:streamApiRequest', document),
    bidiApiRequest: (document: string) =>
      ipcRenderer.invoke('api:bidiApiRequest', document),
    sendBidiData: (streamId: string, base64: string) =>
      ipcRenderer.invoke('api:sendBidiData', streamId, base64),
    closeBidi: (streamId: string) =>
      ipcRenderer.invoke('api:closeBidi', streamId),
    cancelStream: (streamId: string) =>
      ipcRenderer.invoke('api:cancelStream', streamId),
    onStreamEvent: (callback: (envelope: ApiStreamEnvelope) => void) =>
      subscription('api:stream-event', callback),
    listHistory: (offset = 0, limit = 100) =>
      ipcRenderer.invoke('api:listHistory', { offset, limit }),
    clearHistory: () => ipcRenderer.invoke('api:clearHistory'),
    clearCookies: (id: string) => ipcRenderer.invoke('api:clearCookies', id),
  },
  rules: {
    get: () => ipcRenderer.invoke('rules:get'),
    set: (json: string) => ipcRenderer.invoke('rules:set', json),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (json: string) => ipcRenderer.invoke('settings:set', json),
  },
  paused: {
    list: () => ipcRenderer.invoke('paused:list'),
    resolve: (params: ResolvePausedParams) =>
      ipcRenderer.invoke('paused:resolve', params),
  },
  devices: {
    beginPairing: (deviceName: string, deviceKind: string) =>
      ipcRenderer.invoke('devices:beginPairing', deviceName, deviceKind),
    listDevices: () => ipcRenderer.invoke('devices:listDevices'),
    revokeDevice: (deviceId: string) =>
      ipcRenderer.invoke('devices:revokeDevice', deviceId),
    remoteStatus: () => ipcRenderer.invoke('devices:remoteStatus'),
    setRemoteAccess: (enabled: boolean, listen?: string) =>
      ipcRenderer.invoke('devices:setRemoteAccess', enabled, listen),
  },
  ca: {
    getCertificate: () => ipcRenderer.invoke('ca:getCertificate'),
  },
  http: {
    request: (params: HttpRequestParams) =>
      ipcRenderer.invoke('http:request', params),
    cancel: (requestId: string) => ipcRenderer.invoke('http:cancel', requestId),
  },
  httpStream: {
    start: (params: StreamHttpStartParams) =>
      ipcRenderer.invoke('http-stream:start', params),
    cancel: (streamId: string) =>
      ipcRenderer.invoke('http-stream:cancel', streamId),
    onEvent: (callback: (event: StreamHttpEventRow) => void) =>
      subscription('http-stream:event', callback),
  },
  oauth: {
    authorizeLoopback: (params: OAuthLoopbackParams) =>
      ipcRenderer.invoke('oauth:authorizeLoopback', params),
    cancelLoopback: (flowId: string) =>
      ipcRenderer.invoke('oauth:cancelLoopback', flowId),
  },
  websocket: {
    connect: (params: WebSocketConnectParams) =>
      ipcRenderer.invoke('ws:connect', params),
    send: (params: WebSocketSendParams) => ipcRenderer.invoke('ws:send', params),
    close: (connectionId: string) =>
      ipcRenderer.invoke('ws:close', connectionId),
    onEvent: (callback: (event: WebSocketEventRow) => void) =>
      subscription('ws:event', callback),
  },
  socketio: {
    connect: (params: SocketIoConnectParams) =>
      ipcRenderer.invoke('socketio:connect', params),
    emit: (params: SocketIoEmitParams) =>
      ipcRenderer.invoke('socketio:emit', params),
    ack: (params: SocketIoAckParams) =>
      ipcRenderer.invoke('socketio:ack', params),
    close: (connectionId: string) =>
      ipcRenderer.invoke('socketio:close', connectionId),
    onEvent: (callback: (event: SocketIoEventRow) => void) =>
      subscription('socketio:event', callback),
  },
  mqtt: {
    connect: (params: MqttConnectParams) =>
      ipcRenderer.invoke('mqtt:connect', params),
    subscribe: (params: MqttSubscribeParams) =>
      ipcRenderer.invoke('mqtt:subscribe', params),
    unsubscribe: (params: MqttUnsubscribeParams) =>
      ipcRenderer.invoke('mqtt:unsubscribe', params),
    publish: (params: MqttPublishParams) =>
      ipcRenderer.invoke('mqtt:publish', params),
    ping: (connectionId: string) =>
      ipcRenderer.invoke('mqtt:ping', connectionId),
    close: (connectionId: string) =>
      ipcRenderer.invoke('mqtt:close', connectionId),
    respondAuth: (params: MqttAuthResponseParams) =>
      ipcRenderer.invoke('mqtt:authResponse', params),
    reauthenticate: (params: MqttReauthenticateParams) =>
      ipcRenderer.invoke('mqtt:reauthenticate', params),
    onEvent: (callback: (event: MqttEventRow) => void) =>
      subscription('mqtt:event', callback),
  },
  aws: {
    credentials: (profile: string) =>
      ipcRenderer.invoke('aws:credentials', profile),
  },
  requestlyPackages: {
    state: () => ipcRenderer.invoke('requestly-packages:state'),
    resolve: (specifiers: string[]) =>
      ipcRenderer.invoke('requestly-packages:resolve', specifiers),
    install: (specifiers: string[], consent: boolean) =>
      ipcRenderer.invoke('requestly-packages:install', specifiers, consent),
    remove: (name: string) =>
      ipcRenderer.invoke('requestly-packages:remove', name),
    addDirectory: (directory: string) =>
      ipcRenderer.invoke('requestly-packages:addDirectory', directory),
    removeDirectory: (directory: string) =>
      ipcRenderer.invoke('requestly-packages:removeDirectory', directory),
  },
  desktop: {
    getSettings: () => ipcRenderer.invoke('desktop:getSettings'),
    setSettings: (patch: Partial<DesktopSettings>) =>
      ipcRenderer.invoke('desktop:setSettings', patch),
    onAction: (callback: (action: ShellAction) => void) =>
      subscription('desktop:action', callback),
    updateTray: (status: TrayStatus) =>
      ipcRenderer.invoke('desktop:updateTray', status),
  },
  system: {
    status: (caPath?: string) =>
      ipcRenderer.invoke('system:status', caPath),
    setProxy: (enabled: boolean, host: string, port: number) =>
      ipcRenderer.invoke('system:setProxy', enabled, host, port),
    setCaTrust: (trusted: boolean, caPath: string) =>
      ipcRenderer.invoke('system:setCaTrust', trusted, caPath),
  },
  android: {
    list: () => ipcRenderer.invoke('android:list'),
    start: (serial: string, proxyPort: number, caPath: string) =>
      ipcRenderer.invoke('android:start', serial, proxyPort, caPath),
    stop: (serial: string, caPath: string) =>
      ipcRenderer.invoke('android:stop', serial, caPath),
    startEmulator: (id: string) => ipcRenderer.invoke('android:startEmulator', id),
  },
  window: {
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggleMaximize'),
    close: () => ipcRenderer.send('window:close'),
    setUnsaved: (names: string[]) => ipcRenderer.send('window:setUnsaved', names),
  },
};

contextBridge.exposeInMainWorld('htk', bridge);
