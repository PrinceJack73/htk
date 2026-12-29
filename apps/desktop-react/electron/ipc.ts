import { app, ipcMain } from 'electron';
import type {
  ApiCollectionDocument,
  DaemonState,
  DesktopSettings,
  FileFilter,
  GrpcReflectionParams,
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
  SocketIoAckParams,
  SocketIoConnectParams,
  SocketIoEmitParams,
  StreamEventsParams,
  StreamHttpStartParams,
  TrayStatus,
  WebSocketConnectParams,
  WebSocketSendParams,
} from '../shared/contract';
import type { WebContents } from 'electron';
import { resolveDaemonBinary, type DaemonSupervisor } from './daemon';
import type { AndroidCapture } from './android';
import type { DesktopShell } from './desktop';
import {
  openFileDialog,
  saveFileDialog,
  saveTextDialog,
} from './dialogs';
import type { HtkGrpcClient } from './grpc';
import { reflectGrpcServer } from './grpc-reflection';
import { cancelHttpRequest, httpRequest } from './http';
import { HttpStreamManager } from './http-stream';
import {
  OAuthDeepLinkDispatcher,
  runOAuthCustomSchemeFlow,
  runOAuthLoopbackFlow,
} from './oauth-loopback';
import { analyzeOAuthCallbackUrl } from '../shared/oauth-callback';
import { MqttManager, type MqttConnectOptions } from './mqtt';
import { SocketIoManager } from './socketio';
import { WebSocketManager, type WebSocketConnectOptions } from './websocket';
import { awsCredentials } from './aws';
import { RequestlyPackageManager } from './requestly-packages';
import { dataDirectory, describeError } from './paths';
import { openExternalUrl } from './safe-url';
import {
  secretDelete,
  secretGet,
  secretSet,
  storageRead,
  storageRemove,
  storageWrite,
} from './storage';
import {
  getSystemStatus,
  setSystemCaTrust,
  setSystemProxy,
} from './system';
import type { WindowController } from './window';

export interface IpcContext {
  supervisor: DaemonSupervisor;
  grpcClient: HtkGrpcClient;
  desktop: DesktopShell;
  android: AndroidCapture;
  windows: WindowController;
  buildDaemonState(): Promise<DaemonState>;
  oauthDeepLinks: OAuthDeepLinkDispatcher;
}

function proxyConnectHost(host: string): string {
  const trimmed = String(host ?? '')
    .trim()
    .replace(/^\[|\]$/g, '');
  if (!trimmed || trimmed === '0.0.0.0' || trimmed === '::') return '127.0.0.1';
  return trimmed;
}

async function resolveProxyRoute(
  ctx: IpcContext,
): Promise<WebSocketConnectOptions & MqttConnectOptions> {
  try {
    const daemon = await ctx.buildDaemonState();
    const host = proxyConnectHost(daemon.status?.proxyHost ?? '');
    const port = daemon.status?.proxyPort ?? 0;
    if (daemon.phase === 'connected' && host && port > 0) {
      return {
        proxy: {
          host,
          port,
          caPath: daemon.status?.caPath,
        },
      };
    }
    if (daemon.phase !== 'connected') {
      return {
        directReason: `Daemon is ${daemon.phase}; connected directly without capture.`,
      };
    }
    const detail = daemon.error ? ` (${daemon.error})` : '';
    return {
      directReason: `Daemon proxy address is unavailable${detail}; connected directly without capture.`,
    };
  } catch (error) {
    return {
      directReason: `Daemon status unavailable (${describeError(error)}); connected directly without capture.`,
    };
  }
}

export function registerIpc(ctx: IpcContext): void {
  const { supervisor, grpcClient, desktop, windows, oauthDeepLinks } = ctx;
  const requestlyPackages = new RequestlyPackageManager();
  app.once('before-quit', () => requestlyPackages.dispose());
  const websocketManager = new WebSocketManager<WebContents>((sender, event) => {
    if (!sender.isDestroyed()) sender.send('ws:event', event);
  });
  const trackedWsSenders = new WeakSet<WebContents>();
  const trackWsSender = (sender: WebContents) => {
    if (trackedWsSenders.has(sender)) return;
    trackedWsSenders.add(sender);
    sender.once('destroyed', () => websocketManager.closeSender(sender));
  };
  const socketIoManager = new SocketIoManager<WebContents>((sender, event) => {
    if (!sender.isDestroyed()) sender.send('socketio:event', event);
  });
  const trackedSocketIoSenders = new WeakSet<WebContents>();
  const trackSocketIoSender = (sender: WebContents) => {
    if (trackedSocketIoSenders.has(sender)) return;
    trackedSocketIoSenders.add(sender);
    sender.once('destroyed', () => socketIoManager.closeSender(sender));
  };
  const httpStreamManager = new HttpStreamManager<WebContents>((sender, event) => {
    if (!sender.isDestroyed()) sender.send('http-stream:event', event);
  });
  const trackedHttpStreamSenders = new WeakSet<WebContents>();
  const trackHttpStreamSender = (sender: WebContents) => {
    if (trackedHttpStreamSenders.has(sender)) return;
    trackedHttpStreamSenders.add(sender);
    sender.once('destroyed', () => httpStreamManager.closeSender(sender));
  };
  const mqttManager = new MqttManager<WebContents>((sender, event) => {
    if (!sender.isDestroyed()) sender.send('mqtt:event', event);
  });
  const trackedMqttSenders = new WeakSet<WebContents>();
  const trackMqttSender = (sender: WebContents) => {
    if (trackedMqttSenders.has(sender)) return;
    trackedMqttSenders.add(sender);
    sender.once('destroyed', () => mqttManager.closeSender(sender));
  };

  // ---------------------------------------------------------------- app / storage

  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    isPackaged: app.isPackaged,
    dataDirectory: dataDirectory(),
    htkPath: resolveDaemonBinary(),
  }));

  ipcMain.handle('app:openExternal', (_event, url: string) =>
    openExternalUrl(url),
  );

  ipcMain.handle('storage:read', (_event, name: string) => storageRead(name));
  ipcMain.handle('storage:write', (_event, name: string, text: string) =>
    storageWrite(name, text),
  );
  ipcMain.handle('storage:remove', (_event, name: string) =>
    storageRemove(name),
  );

  ipcMain.handle('secrets:get', (_event, name: string) => secretGet(name));
  ipcMain.handle('secrets:set', (_event, name: string, value: string) =>
    secretSet(name, value),
  );
  ipcMain.handle('secrets:delete', (_event, name: string) =>
    secretDelete(name),
  );

  ipcMain.handle('dialogs:openFile', (_event, filters?: FileFilter[]) =>
    openFileDialog(filters),
  );
  ipcMain.handle(
    'dialogs:saveFile',
    (_event, defaultName: string, base64: string) =>
      saveFileDialog(defaultName, base64),
  );
  ipcMain.handle(
    'dialogs:saveText',
    (_event, defaultName: string, text: string) =>
      saveTextDialog(defaultName, text),
  );

  // ---------------------------------------------------------------- daemon

  ipcMain.handle('daemon:state', () => ctx.buildDaemonState());
  ipcMain.handle('daemon:ensure', async () => {
    await supervisor.ensureRunning();
    return ctx.buildDaemonState();
  });
  ipcMain.handle('daemon:restart', async () => {
    await supervisor.restart();
    return ctx.buildDaemonState();
  });

  // ---------------------------------------------------------------- window

  ipcMain.handle('window:isMaximized', () => windows.isMaximized());
  ipcMain.on('window:minimize', () => windows.minimize());
  ipcMain.on('window:toggleMaximize', () => windows.toggleMaximize());
  ipcMain.on('window:close', () => windows.close());
  ipcMain.on('window:setUnsaved', (_event, names: unknown) =>
    windows.setUnsaved(Array.isArray(names) ? names.map(String) : []),
  );

  // ---------------------------------------------------------------- capture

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
      return grpcClient.subscribeCapture(
        params,
        (captureEvent) => {
          if (!sender.isDestroyed()) sender.send('capture:event', captureEvent);
        },
        (message) => {
          if (!sender.isDestroyed()) {
            sender.send('capture:stream-error', message);
          }
        },
      );
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  });
  ipcMain.handle('capture:unsubscribe', () => {
    grpcClient.cancelCapture();
  });
  ipcMain.handle('capture:replay', (_event, params: ReplayParams) =>
    grpcClient.replay(params),
  );
  ipcMain.handle('capture:exportSession', (_event, sessionId: string) =>
    grpcClient.exportSession(sessionId),
  );
  ipcMain.handle(
    'capture:importHar',
    (_event, json: string, name?: string) =>
      grpcClient.importHar(json, name ?? ''),
  );
  ipcMain.handle(
    'capture:getSseEvents',
    (_event, exchangeId: string, offset?: number, limit?: number) =>
      grpcClient.getSseEvents(exchangeId, offset ?? 0, limit ?? 10_000),
  );
  ipcMain.handle(
    'capture:wsFrames',
    (
      _event,
      params: { exchangeId: string; limit?: number; query?: string },
    ) => grpcClient.wsFrames(params),
  );
  ipcMain.handle('capture:sendWsFrame', (_event, params: SendWsFrameParams) =>
    grpcClient.sendWsFrame(params),
  );
  ipcMain.handle('capture:sendWsFrames', (_event, params: SendWsFramesParams) =>
    grpcClient.sendWsFrames(params),
  );

  // ---------------------------------------------------------------- sessions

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
  ipcMain.handle(
    'sessions:rename',
    (_event, sessionId: string, name: string) =>
      grpcClient.renameSession(sessionId, name),
  );
  ipcMain.handle('sessions:delete', (_event, sessionId: string) =>
    grpcClient.deleteSession(sessionId),
  );

  // ---------------------------------------------------------------- API client

  ipcMain.handle('api:listCollections', () => grpcClient.listApiCollections());
  ipcMain.handle(
    'api:saveCollection',
    (_event, document: ApiCollectionDocument) =>
      grpcClient.saveApiCollection(document),
  );
  ipcMain.handle('api:deleteCollection', (_event, id: string) =>
    grpcClient.deleteApiCollection(id),
  );
  ipcMain.handle('api:sendRequest', (_event, document: string, requestId?: string) =>
    grpcClient.sendApiRequest(document, requestId),
  );
  ipcMain.handle(
    'api:reflectGrpcSchema',
    (_event, params: GrpcReflectionParams) => reflectGrpcServer(params),
  );
  ipcMain.handle('api:cancelRequest', (_event, requestId: string) => {
    grpcClient.cancelApiRequest(requestId);
  });
  ipcMain.handle('api:streamApiRequest', (_event, document: string) =>
    grpcClient.streamApiRequest(document),
  );
  ipcMain.handle('api:bidiApiRequest', (_event, document: string) =>
    grpcClient.bidiApiRequest(document),
  );
  ipcMain.handle(
    'api:sendBidiData',
    (_event, streamId: string, base64: string) =>
      grpcClient.sendBidiData(streamId, base64),
  );
  ipcMain.handle('api:closeBidi', (_event, streamId: string) =>
    grpcClient.closeBidi(streamId),
  );
  ipcMain.handle('api:cancelStream', (_event, streamId: string) =>
    grpcClient.cancelStream(streamId),
  );
  ipcMain.handle(
    'api:listHistory',
    (_event, params: { offset?: number; limit?: number }) =>
      grpcClient.listApiHistory(params.offset ?? 0, params.limit ?? 100),
  );
  ipcMain.handle('api:clearHistory', () => grpcClient.clearApiHistory());
  ipcMain.handle('api:clearCookies', (_event, id: string) =>
    grpcClient.clearApiCookies(id),
  );

  // ---------------------------------------------------------------- rules / settings / paused

  ipcMain.handle('rules:get', () => grpcClient.getRules());
  ipcMain.handle('rules:set', (_event, json: string) => grpcClient.setRules(json));

  ipcMain.handle('settings:get', () => grpcClient.getSettings());
  ipcMain.handle('settings:set', (_event, json: string) =>
    grpcClient.setSettings(json),
  );

  ipcMain.handle('paused:list', () => grpcClient.listPaused());
  ipcMain.handle('paused:resolve', (_event, params: ResolvePausedParams) =>
    grpcClient.resolvePaused(params),
  );

  // ---------------------------------------------------------------- devices / pairing

  ipcMain.handle(
    'devices:beginPairing',
    (_event, deviceName: string, deviceKind: string) =>
      grpcClient.beginPairing(deviceName, deviceKind),
  );
  ipcMain.handle('devices:listDevices', () => grpcClient.listDevices());
  ipcMain.handle('devices:revokeDevice', (_event, deviceId: string) =>
    grpcClient.revokeDevice(deviceId),
  );
  ipcMain.handle('devices:remoteStatus', () => grpcClient.remoteStatus());
  ipcMain.handle(
    'devices:setRemoteAccess',
    (_event, enabled: boolean, listen?: string) =>
      grpcClient.setRemoteAccess(enabled, listen),
  );

  // ---------------------------------------------------------------- CA / HTTP / desktop / system

  ipcMain.handle('ca:getCertificate', () => grpcClient.getCaCertificate());
  ipcMain.handle('http:request', (_event, params: HttpRequestParams) =>
    httpRequest(params),
  );
  ipcMain.handle('http:cancel', (_event, requestId: string) => {
    cancelHttpRequest(requestId);
  });
  ipcMain.handle(
    'http-stream:start',
    async (event, params: StreamHttpStartParams) => {
      trackHttpStreamSender(event.sender);
      const options = await resolveProxyRoute(ctx);
      return httpStreamManager.start(event.sender, params, options);
    },
  );
  ipcMain.handle('http-stream:cancel', (_event, streamId: string) => {
    httpStreamManager.cancel(streamId);
  });
  ipcMain.handle(
    'ws:connect',
    async (event, params: WebSocketConnectParams) => {
      trackWsSender(event.sender);
      const options = await resolveProxyRoute(ctx);
      return websocketManager.connect(event.sender, params, options);
    },
  );
  ipcMain.handle('ws:send', (_event, params: WebSocketSendParams) =>
    websocketManager.send(params),
  );
  ipcMain.handle('ws:close', (_event, connectionId: string) => {
    websocketManager.close(connectionId);
  });
  ipcMain.handle(
    'socketio:connect',
    async (event, params: SocketIoConnectParams) => {
      trackSocketIoSender(event.sender);
      const options = await resolveProxyRoute(ctx);
      return socketIoManager.connect(event.sender, params, options);
    },
  );
  ipcMain.handle('socketio:emit', (_event, params: SocketIoEmitParams) =>
    socketIoManager.emit(params),
  );
  ipcMain.handle('socketio:ack', (_event, params: SocketIoAckParams) =>
    socketIoManager.ack(params),
  );
  ipcMain.handle('socketio:close', (_event, connectionId: string) => {
    socketIoManager.close(connectionId);
  });
  ipcMain.handle(
    'mqtt:connect',
    async (event, params: MqttConnectParams) => {
      trackMqttSender(event.sender);
      const options = await resolveProxyRoute(ctx);
      return mqttManager.connect(event.sender, params, options);
    },
  );
  ipcMain.handle('mqtt:subscribe', (_event, params: MqttSubscribeParams) =>
    mqttManager.subscribe(params),
  );
  ipcMain.handle(
    'mqtt:unsubscribe',
    (_event, params: MqttUnsubscribeParams) => mqttManager.unsubscribe(params),
  );
  ipcMain.handle('mqtt:publish', (_event, params: MqttPublishParams) =>
    mqttManager.publish(params),
  );
  ipcMain.handle('mqtt:ping', (_event, connectionId: string) =>
    mqttManager.ping(connectionId),
  );
  ipcMain.handle('mqtt:close', (_event, connectionId: string) => {
    mqttManager.close(connectionId);
  });
  ipcMain.handle(
    'mqtt:authResponse',
    (_event, params: MqttAuthResponseParams) =>
      mqttManager.respondAuth(params),
  );
  ipcMain.handle(
    'mqtt:reauthenticate',
    (_event, params: MqttReauthenticateParams) =>
      mqttManager.reauthenticate(params),
  );
  ipcMain.handle('aws:credentials', (_event, profile: string) =>
    awsCredentials(profile),
  );

  ipcMain.handle('requestly-packages:state', () => requestlyPackages.state());
  ipcMain.handle('requestly-packages:resolve', (_event, specifiers: string[]) =>
    requestlyPackages.resolve(specifiers),
  );
  ipcMain.handle(
    'requestly-packages:install',
    (_event, specifiers: string[], consent: boolean) =>
      requestlyPackages.install(specifiers, consent),
  );
  ipcMain.handle('requestly-packages:remove', (_event, name: string) =>
    requestlyPackages.remove(name),
  );
  ipcMain.handle(
    'requestly-packages:addDirectory',
    (_event, directory: string) => requestlyPackages.addDirectory(directory),
  );
  ipcMain.handle(
    'requestly-packages:removeDirectory',
    (_event, directory: string) =>
      requestlyPackages.removeDirectory(directory),
  );

  // ---------------------------------------------------------------- OAuth loopback

  const oauthFlows = new Map<string, { cancel: (reason?: string) => void }>();
  ipcMain.handle(
    'oauth:authorizeLoopback',
    async (_event, params: OAuthLoopbackParams) => {
      const flowId = typeof params?.flowId === 'string' ? params.flowId.trim() : '';
      if (!flowId) throw new Error('OAuth flow id is required.');
      if (flowId.length > 128) throw new Error('OAuth flow id is too long.');
      if (oauthFlows.has(flowId)) {
        throw new Error('An OAuth authorization flow with this id is already running.');
      }
      const authorizationUrl =
        typeof params?.authorizationUrl === 'string' ? params.authorizationUrl.trim() : '';
      const state = typeof params?.state === 'string' ? params.state : '';
      if (!authorizationUrl) throw new Error('OAuth authorization URL is required.');
      if (!state.trim()) throw new Error('OAuth state is required.');
      const redirectUri =
        typeof params?.redirectUri === 'string' ? params.redirectUri.trim() : '';
      if (redirectUri.length > 2048) {
        throw new Error('OAuth callback URL is too long.');
      }
      const callback = analyzeOAuthCallbackUrl(redirectUri);
      if (callback.kind === 'invalid') {
        throw new Error(callback.reason ?? 'OAuth callback URL is invalid.');
      }
      if (callback.kind === 'manual') {
        throw new Error(
          'This callback URL must be completed with the manual callback flow in the app.',
        );
      }
      const responseType = params?.responseType === 'token' ? 'token' : 'code';
      const requestedTimeout = Number(params?.timeoutMs);
      const timeoutMs =
        Number.isFinite(requestedTimeout) && requestedTimeout > 0
          ? Math.min(Math.max(Math.round(requestedTimeout), 1000), 10 * 60_000)
          : 5 * 60_000;

      if (callback.kind === 'custom-scheme') {
        return await runOAuthCustomSchemeFlow({
          dispatcher: oauthDeepLinks,
          flowId,
          authorizationUrl,
          expectedState: state,
          redirectUri: callback.redirectUri,
          responseType,
          timeoutMs,
          openExternal: openExternalUrl,
          onSession: (session) => {
            oauthFlows.set(flowId, { cancel: session.cancel });
          },
          onSessionClosed: () => {
            oauthFlows.delete(flowId);
          },
        });
      }

      return await runOAuthLoopbackFlow({
        authorizationUrl,
        expectedState: state,
        responseType,
        timeoutMs,
        ...(callback.kind === 'loopback'
          ? { redirectUri: callback.redirectUri }
          : {}),
        openExternal: openExternalUrl,
        onSession: (session) => {
          oauthFlows.set(flowId, { cancel: session.cancel });
        },
        onSessionClosed: () => {
          oauthFlows.delete(flowId);
        },
      });
    },
  );
  ipcMain.handle('oauth:cancelLoopback', (_event, flowId: string) => {
    if (typeof flowId !== 'string') return;
    const id = flowId.trim();
    const flow = oauthFlows.get(id);
    if (flow) {
      flow.cancel('Authorization cancelled.');
      return;
    }
    oauthDeepLinks.cancel(id, 'Authorization cancelled.');
  });

  ipcMain.handle('desktop:getSettings', () => desktop.getSettings());
  ipcMain.handle(
    'desktop:setSettings',
    (_event, patch: Partial<DesktopSettings>) => desktop.setSettings(patch),
  );
  ipcMain.handle('desktop:updateTray', (_event, status: TrayStatus) => {
    desktop.updateTray(status);
  });

  ipcMain.handle('android:list', () => ctx.android.list());
  ipcMain.handle(
    'android:start',
    (_event, serial: string, proxyPort: number, caPath: string) =>
      ctx.android.start(serial, proxyPort, caPath),
  );
  ipcMain.handle('android:stop', (_event, serial: string, caPath: string) =>
    ctx.android.stop(serial, caPath),
  );
  ipcMain.handle('android:startEmulator', (_event, id: string) =>
    ctx.android.startEmulator(id),
  );

  ipcMain.handle('system:status', (_event, caPath?: string) =>
    getSystemStatus(caPath),
  );
  ipcMain.handle(
    'system:setProxy',
    (_event, enabled: boolean, host: string, port: number) =>
      setSystemProxy(enabled, host, port),
  );
  ipcMain.handle(
    'system:setCaTrust',
    (_event, trusted: boolean, caPath: string) =>
      setSystemCaTrust(trusted, caPath),
  );
}
