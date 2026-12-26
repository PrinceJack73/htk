'use strict';

/**
 * Minimal real Electron main process used by oauth-deeplink-smoke.mjs.
 * It wires the same protocol registration + open-url / second-instance
 * delivery paths as electron/main.ts against the compiled OAuth dispatcher,
 * using an isolated temp userData directory and protocol scheme.
 */
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const configArg = process.argv.find((arg) => arg.startsWith('--oauth-smoke-config='));
if (!configArg) {
  console.error('Missing --oauth-smoke-config=<path>');
  app.exit(2);
}
const config = JSON.parse(
  fs.readFileSync(configArg.slice('--oauth-smoke-config='.length), 'utf8'),
);

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function logEvent(value) {
  try {
    fs.mkdirSync(path.dirname(config.eventsFile), { recursive: true });
    fs.appendFileSync(
      config.eventsFile,
      `${JSON.stringify({ at: Date.now(), pid: process.pid, ...value })}\n`,
    );
  } catch {
    // Logging is best effort.
  }
}

app.setName('HTK OAuth Deep Link Smoke');
app.setPath('userData', config.userData);
app.setPath('sessionData', path.join(config.userData, 'session'));

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  logEvent({ type: 'second-process-exit' });
  app.quit();
} else {
  const oauthDir = path.join(config.modulesRoot, 'dist-electron', 'electron');
  const { OAuthDeepLinkDispatcher } = require(path.join(oauthDir, 'oauth-loopback.js'));
  const {
    dispatchDeepLinkArgs,
    registerOAuthProtocol,
    resolveOAuthProtocolRegistration,
    unregisterOAuthProtocol,
  } = require(path.join(oauthDir, 'oauth-protocol.js'));

  const protocolClient = {
    setAsDefaultProtocolClient: (scheme, executablePath, args) =>
      executablePath
        ? app.setAsDefaultProtocolClient(scheme, executablePath, args)
        : app.setAsDefaultProtocolClient(scheme),
    removeAsDefaultProtocolClient: (scheme) =>
      app.removeAsDefaultProtocolClient(scheme),
  };
  const registrationContext = {
    isPackaged: app.isPackaged,
    defaultApp: Boolean(process.defaultApp),
    execPath: process.execPath,
    argv: process.argv,
  };
  function isProtocolRegistered() {
    try {
      const plan = resolveOAuthProtocolRegistration(
        config.scheme,
        registrationContext,
      );
      return plan.executablePath
        ? app.isDefaultProtocolClient(
            config.scheme,
            plan.executablePath,
            plan.args,
          )
        : app.isDefaultProtocolClient(config.scheme);
    } catch {
      return false;
    }
  }
  const dispatcher = new OAuthDeepLinkDispatcher({
    registerProtocol: (scheme) => {
      const registered = registerOAuthProtocol(
        protocolClient,
        scheme,
        registrationContext,
      );
      logEvent({ type: 'register-protocol', scheme, registered });
      if (!registered) {
        throw new Error(`The operating system did not accept ${scheme}:// protocol registration.`);
      }
    },
    unregisterProtocol: (scheme) => {
      const removed = unregisterOAuthProtocol(protocolClient, scheme);
      logEvent({ type: 'unregister-protocol', scheme, removed });
    },
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    const handled = dispatcher.handleUrl(url);
    logEvent({ type: 'open-url', url, handled });
  });

  app.on('second-instance', (_event, commandLine) => {
    const handledUrl = dispatchDeepLinkArgs(commandLine, dispatcher);
    logEvent({ type: 'second-instance', commandLine, handledUrl });
  });

  let exiting = false;
  function cleanupAndExit() {
    if (exiting) return;
    exiting = true;
    try {
      unregisterOAuthProtocol(protocolClient, config.scheme);
    } catch {
      // Best effort.
    }
    app.quit();
  }
  process.on('SIGTERM', cleanupAndExit);
  process.on('SIGINT', cleanupAndExit);

  app
    .whenReady()
    .then(async () => {
      try {
        const session = await dispatcher.begin('smoke-flow', {
          authorizationUrl: config.authorizationUrl,
          expectedState: config.expectedState,
          redirectUri: config.redirectUri,
          timeoutMs: config.timeoutMs ?? 30_000,
        });
        writeJson(config.readyFile, {
          ok: true,
          pid: process.pid,
          scheme: config.scheme,
          redirectUri: session.redirectUri,
          authorizationUrl: session.authorizationUrl,
          isPackaged: app.isPackaged,
          defaultApp: Boolean(process.defaultApp),
          processArgv: process.argv,
          registered: isProtocolRegistered(),
        });
        try {
          const result = await session.result;
          const duplicateHandled = dispatcher.handleUrl(
            `${config.redirectUri}?code=${encodeURIComponent(config.code)}&state=${encodeURIComponent(config.expectedState)}`,
          );
          logEvent({ type: 'duplicate-after-result', handled: duplicateHandled });
          writeJson(config.resultFile, {
            ok: true,
            result,
            duplicateHandled,
          });
          // The dispatcher releases/unregisters asynchronously after result.
          setTimeout(() => {
            const registeredAfterCleanup = isProtocolRegistered();
            writeJson(config.cleanupFile, {
              isDefaultProtocolClient: registeredAfterCleanup,
            });
            logEvent({
              type: 'cleanup-check',
              isDefaultProtocolClient: registeredAfterCleanup,
            });
          }, 250);
        } catch (error) {
          writeJson(config.resultFile, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            code: error && typeof error === 'object' ? error.code : undefined,
          });
        }
      } catch (error) {
        writeJson(config.readyFile, {
          ok: false,
          pid: process.pid,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      // Stay alive briefly so duplicate/unrelated deliveries and cleanup checks run.
      const started = Date.now();
      const timer = setInterval(() => {
        const shouldQuit =
          fs.existsSync(config.quitFile) || Date.now() - started > 45_000;
        if (shouldQuit) {
          clearInterval(timer);
          cleanupAndExit();
        }
      }, 50);
    })
    .catch((error) => {
      writeJson(config.readyFile, {
        ok: false,
        pid: process.pid,
        error: error instanceof Error ? error.message : String(error),
      });
      cleanupAndExit();
    });
}
