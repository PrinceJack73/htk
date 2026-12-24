import { app, BrowserWindow, ipcMain, shell } from 'electron';
import os from 'node:os';
import path from 'node:path';
import type {
  ApiCollectionDocument,
  DaemonState,
  ResolvePausedParams,
  SearchExchangesParams,
  SessionExchangesParams,
  StreamEventsParams,
} from '../shared/contract';
import { DaemonSupervisor } from './daemon';
import { HtkGrpcClient } from './grpc';

app.setName('HTK');

const supervisor = new DaemonSupervisor();
const grpcClient = new HtkGrpcClient();
let mainWindow: BrowserWindow | null = null;
let quitting = false;

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function buildDaemonState(): Promise<DaemonState> {
  const base = supervisor.getState();
  if (base.phase !== 'connected') return base;
  try {
    const status = await grpcClient.getStatus();
    return { ...base, status, error: undefined };
  } catch (error) {
    return { ...base, error: describeError(error) };
  }
}

let broadcastPending = false;
async function broadcastDaemonState(): Promise<void> {
  if (broadcastPending) return;
  broadcastPending = true;
  try {
    const state = await buildDaemonState();
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('daemon:state', state);
    }
  } finally {
    broadcastPending = false;
  }
}

supervisor.on('state', (state: DaemonState) => {
  if (state.phase === 'connected' || state.phase === 'stopped') {
    grpcClient.resetConnection();
  }
  void broadcastDaemonState();
});

function createWindow(): void {
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: '#0A0B0D',
    title: 'HTK',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'));
  }
}

function registerIpc(): void {
  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    isPackaged: app.isPackaged,
    dataDirectory: path.join(os.homedir(), '.htk'),
  }));

  ipcMain.handle('daemon:state', () => buildDaemonState());
  ipcMain.handle('daemon:ensure', async () => {
    await supervisor.ensureRunning();
    return buildDaemonState();
  });
  ipcMain.handle('daemon:restart', async () => {
    await supervisor.restart();
    return buildDaemonState();
  });

  ipcMain.handle('window:isMaximized', () => mainWindow?.isMaximized() ?? false);
  ipcMain.on('window:minimize', () => mainWindow?.minimize());
  ipcMain.on('window:toggleMaximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:close', () => mainWindow?.close());

  ipcMain.handle('capture:search', (_event, params: SearchExchangesParams) =>
    grpcClient.searchExchanges(params),
  );
  ipcMain.handle(
    'capture:sessionExchanges',
    (_event, params: SessionExchangesParams) =>
      grpcClient.sessionExchanges(params),
  );
  ipcMain.handle(
    'capture:blob',
    (_event, params: { blobId: string; offset?: number; length?: number }) =>
      grpcClient.blob(params.blobId, params.offset ?? 0, params.length ?? 0),
  );
  ipcMain.handle('capture:subscribe', (event, params: StreamEventsParams) => {
    try {
      const sender = event.sender;
      grpcClient.subscribeCapture(
        params,
        (captureEvent) => {
          if (!sender.isDestroyed()) sender.send('capture:event', captureEvent);
        },
        (message) => {
          if (!sender.isDestroyed()) sender.send('capture:stream-error', message);
        },
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  });
  ipcMain.handle('capture:unsubscribe', () => {
    grpcClient.cancelCapture();
  });

  ipcMain.handle('sessions:list', (_event, limit?: number) =>
    grpcClient.listSessions(limit ?? 30),
  );
  ipcMain.handle('sessions:start', (_event, name?: string) =>
    grpcClient.startSession(name),
  );
  ipcMain.handle('sessions:pause', () => grpcClient.pauseSession());
  ipcMain.handle('sessions:resume', () => grpcClient.resumeSession());
  ipcMain.handle('sessions:stop', (_event, sessionId?: string) =>
    grpcClient.stopSession(sessionId),
  );

  ipcMain.handle('api:listCollections', () => grpcClient.listApiCollections());
  ipcMain.handle(
    'api:saveCollection',
    (_event, document: ApiCollectionDocument) =>
      grpcClient.saveApiCollection(document),
  );
  ipcMain.handle('api:sendRequest', (_event, document: string) =>
    grpcClient.sendApiRequest(document),
  );
  ipcMain.handle(
    'api:listHistory',
    (_event, params: { offset?: number; limit?: number }) =>
      grpcClient.listApiHistory(params.offset ?? 0, params.limit ?? 100),
  );

  ipcMain.handle('rules:get', () => grpcClient.getRules());
  ipcMain.handle('rules:set', (_event, json: string) => grpcClient.setRules(json));

  ipcMain.handle('paused:list', () => grpcClient.listPaused());
  ipcMain.handle('paused:resolve', (_event, params: ResolvePausedParams) =>
    grpcClient.resolvePaused(params),
  );
}

if (process.env.HTK_REMOTE_DEBUG_PORT) {
  app.commandLine.appendSwitch(
    'remote-debugging-port',
    process.env.HTK_REMOTE_DEBUG_PORT,
  );
}

app.whenReady().then(() => {
  if (process.platform === 'win32') {
    app.setAppUserModelId('tools.htk.desktop');
  }
  registerIpc();
  createWindow();
  void supervisor.ensureRunning().then(() => broadcastDaemonState());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  grpcClient.close();
  void supervisor.stopOwned().finally(() => app.quit());
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => app.quit());
}
