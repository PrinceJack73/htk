import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApiCollectionDocument,
  CaptureEvent,
  DaemonState,
  HtkBridge,
  ResolvePausedParams,
  SearchExchangesParams,
  SessionExchangesParams,
  StreamEventsParams,
} from '../shared/contract';

function subscription<T>(channel: string, callback: (value: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const bridge: HtkBridge = {
  app: {
    info: () => ipcRenderer.invoke('app:info'),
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
  },
  sessions: {
    list: (limit = 30) => ipcRenderer.invoke('sessions:list', limit),
    start: (name = 'desktop') => ipcRenderer.invoke('sessions:start', name),
    pause: () => ipcRenderer.invoke('sessions:pause'),
    resume: () => ipcRenderer.invoke('sessions:resume'),
    stop: (sessionId = '') => ipcRenderer.invoke('sessions:stop', sessionId),
  },
  api: {
    listCollections: () => ipcRenderer.invoke('api:listCollections'),
    saveCollection: (document: ApiCollectionDocument) =>
      ipcRenderer.invoke('api:saveCollection', document),
    sendRequest: (document: string) =>
      ipcRenderer.invoke('api:sendRequest', document),
    listHistory: (offset = 0, limit = 100) =>
      ipcRenderer.invoke('api:listHistory', { offset, limit }),
  },
  rules: {
    get: () => ipcRenderer.invoke('rules:get'),
    set: (json: string) => ipcRenderer.invoke('rules:set', json),
  },
  paused: {
    list: () => ipcRenderer.invoke('paused:list'),
    resolve: (params: ResolvePausedParams) =>
      ipcRenderer.invoke('paused:resolve', params),
  },
  window: {
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggleMaximize'),
    close: () => ipcRenderer.send('window:close'),
  },
};

contextBridge.exposeInMainWorld('htk', bridge);
