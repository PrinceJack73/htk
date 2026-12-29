import { app, BrowserWindow } from 'electron';
import type { DaemonState, ShellAction } from '../shared/contract';
import { appIconPath } from './app-icon';
import { DaemonSupervisor } from './daemon';
import { AndroidCapture } from './android';
import { DesktopShell } from './desktop';
import { HtkGrpcClient } from './grpc';
import { registerIpc } from './ipc';
import { OAuthDeepLinkDispatcher } from './oauth-loopback';
import {
  dispatchDeepLinkArgs,
  registerOAuthProtocol,
  unregisterOAuthProtocol,
} from './oauth-protocol';
import { describeError } from './paths';
import { openExternalUrl } from './safe-url';
import { WindowController } from './window';

app.setName('HTK');

if (process.env.HTK_REMOTE_DEBUG_PORT) {
  app.commandLine.appendSwitch(
    'remote-debugging-port',
    process.env.HTK_REMOTE_DEBUG_PORT,
  );
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  const supervisor = new DaemonSupervisor();
  const grpcClient = new HtkGrpcClient();
  const android = new AndroidCapture();
  let desktopShell: DesktopShell | null = null;
  let windowsController: WindowController | null = null;
  let quitting = false;
  let readyToQuit = false;
  let broadcastInFlight = false;
  let broadcastAgain = false;
  let lastDaemonIdentity = '';

  const protocolClient = {
    setAsDefaultProtocolClient: (
      scheme: string,
      executablePath?: string,
      args?: string[],
    ) =>
      executablePath
        ? app.setAsDefaultProtocolClient(scheme, executablePath, args)
        : app.setAsDefaultProtocolClient(scheme),
    removeAsDefaultProtocolClient: (scheme: string) =>
      app.removeAsDefaultProtocolClient(scheme),
  };
  const oauthDeepLinks = new OAuthDeepLinkDispatcher({
    registerProtocol: (scheme) => {
      const registered = registerOAuthProtocol(protocolClient, scheme, {
        isPackaged: app.isPackaged,
        defaultApp: Boolean(process.defaultApp),
        execPath: process.execPath,
        argv: process.argv,
      });
      if (!registered) {
        throw new Error(
          `The operating system did not accept ${scheme}:// protocol registration.${
            process.platform === 'darwin' && app.isPackaged
              ? ' Packaged macOS builds can only register URL schemes declared in Info.plist.'
              : ''
          }`,
        );
      }
    },
    unregisterProtocol: (scheme) => {
      unregisterOAuthProtocol(protocolClient, scheme);
    },
  });

  function broadcast(channel: string, ...args: unknown[]): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, ...args);
    }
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

  async function broadcastDaemonState(): Promise<void> {
    if (broadcastInFlight) {
      broadcastAgain = true;
      return;
    }
    broadcastInFlight = true;
    try {
      do {
        broadcastAgain = false;
        const state = await buildDaemonState();
        broadcast('daemon:state', state);
      } while (broadcastAgain);
    } finally {
      broadcastInFlight = false;
    }
  }

  function showMainWindow(): void {
    if (
      process.platform === 'darwin' &&
      desktopShell &&
      !desktopShell.getSettings().menuBarMode
    ) {
      try {
        const result: unknown = app.dock?.show();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => undefined);
        }
      } catch {
        // Dock visibility is best effort.
      }
    }
    if (windowsController) windowsController.show();
  }

  supervisor.on('state', (state: DaemonState) => {
    if (state.phase === 'connected') {
      const identity = `${state.owned}:${state.pid ?? ''}:${state.binaryPath ?? ''}`;
      if (lastDaemonIdentity && identity !== lastDaemonIdentity) {
        grpcClient.resetConnection();
      }
      lastDaemonIdentity = identity;
    } else if (state.phase === 'stopped' || state.phase === 'failed') {
      lastDaemonIdentity = '';
      grpcClient.resetConnection();
    }
    void broadcastDaemonState().catch(() => undefined);
  });

  grpcClient.setApiStreamListener((envelope) => {
    broadcast('api:stream-event', envelope);
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (typeof url === 'string') oauthDeepLinks.handleUrl(url);
  });

  app.on('second-instance', (_event, commandLine) => {
    dispatchDeepLinkArgs(commandLine, oauthDeepLinks);
    if (app.isReady()) {
      showMainWindow();
    } else {
      void app
        .whenReady()
        .then(() => showMainWindow())
        .catch(() => undefined);
    }
  });

  void app
    .whenReady()
    .then(() => {
      if (process.platform === 'win32') {
        app.setAppUserModelId('tools.htk.desktop');
      }
      if (process.platform === 'darwin' && app.dock) {
        const icon = appIconPath();
        if (icon) {
          try {
            app.dock.setIcon(icon);
          } catch {
            // Dock icon update is cosmetic; keep starting the app.
          }
        }
      }

      const shell = new DesktopShell({
        showWindow: () => showMainWindow(),
        quit: () => {
          // Give the renderer a beat to receive the `quit` action first.
          setTimeout(() => {
            if (!quitting) app.quit();
          }, 300);
        },
        onAction: (action: ShellAction) => {
          broadcast('desktop:action', action);
        },
      });
      desktopShell = shell;
      shell.init();

      const windows = new WindowController({
        shouldHideOnClose: () => {
          const settings = desktopShell?.getSettings();
          return Boolean(settings?.closeToTray || settings?.menuBarMode);
        },
        isQuitting: () => quitting,
        openExternal: (url: string) => {
          void openExternalUrl(url).catch((error) => {
            console.error(`Could not open external URL: ${describeError(error)}`);
          });
        },
      });
      windowsController = windows;
      windows.create();

      registerIpc({
        supervisor,
        grpcClient,
        desktop: shell,
        android,
        windows,
        buildDaemonState,
        oauthDeepLinks,
      });

      void broadcastDaemonState().catch(() => undefined);
      void supervisor
        .ensureRunning()
        .then(() => broadcastDaemonState())
        .catch((error) => {
          console.error(`Daemon startup failed: ${describeError(error)}`);
        });

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          windowsController?.show();
        } else {
          showMainWindow();
        }
      });
    })
    .catch((error) => {
      console.error(`Application startup failed: ${describeError(error)}`);
      app.quit();
    });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  let signalHandling = false;
  app.on('before-quit', (event) => {
    if (readyToQuit) return;
    event.preventDefault();
    if (quitting) return;
    if (!signalHandling && windowsController?.confirmDiscard() === false) return;
    quitting = true;
    oauthDeepLinks.dispose();
    try {
      grpcClient.close();
    } catch {
      // Closing the client is best effort during shutdown.
    }
    desktopShell?.dispose();
    // Devices lose their internet if they keep pointing at a stopped daemon.
    void android
      .stopAll()
      .catch(() => undefined)
      .then(() => supervisor.stopOwned())
      .catch((error) => {
        console.error(`Daemon shutdown failed: ${describeError(error)}`);
      })
      .finally(() => {
        readyToQuit = true;
        app.quit();
      });
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (signalHandling) {
        app.exit(1);
        return;
      }
      signalHandling = true;
      app.quit();
    });
  }
}
