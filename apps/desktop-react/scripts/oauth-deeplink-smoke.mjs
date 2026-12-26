#!/usr/bin/env node
/**
 * Real OS deep-link click-through smoke harness for OAuth custom schemes.
 *
 * On macOS this copies the Electron runtime to an isolated temp .app with a
 * unique bundle id and CFBundleURLTypes scheme, ad-hoc signs it, launches it
 * with temp userData, then triggers real LaunchServices deliveries with
 * `open <scheme>://...`. It also exercises single-instance second-instance
 * argv forwarding. The user's installed HTK app/data/protocol handlers are
 * never touched.
 *
 * Usage:
 *   npm run build:electron
 *   npm run test:oauth-deeplink:smoke
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, '..');
const require = createRequire(import.meta.url);
const keepTemp = process.argv.includes('--keep-temp');

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
  throw new Error(message);
}

function log(message) {
  console.log(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) {
      fail(`${label} timed out after ${timeoutMs}ms`);
    }
    await sleep(50);
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 30_000,
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function readJsonIfExists(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readEvents(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function requirePreconditions() {
  const loopbackModule = path.join(
    appRoot,
    'dist-electron',
    'electron',
    'oauth-loopback.js',
  );
  const protocolModule = path.join(
    appRoot,
    'dist-electron',
    'electron',
    'oauth-protocol.js',
  );
  if (!fs.existsSync(loopbackModule) || !fs.existsSync(protocolModule)) {
    fail('dist-electron is missing. Run `npm run build:electron` first.');
  }
  if (!fs.existsSync(path.join(scriptDir, 'oauth-deeplink-smoke-fixture.cjs'))) {
    fail('Smoke fixture script is missing.');
  }
}

function prepareMacApp(tempRoot, scheme, bundleId) {
  const electronExecutable = require('electron');
  const sourceAppBundle = path.resolve(electronExecutable, '../../..');
  if (!fs.existsSync(sourceAppBundle)) {
    fail(`Electron app bundle not found at ${sourceAppBundle}`);
  }
  // LaunchServices only routes custom URL schemes to apps installed under
  // ~/Applications (or /Applications). Use a unique temp app there, never the
  // user's real HTK app, and remove it in the harness finally block.
  const applicationsDir = path.join(os.homedir(), 'Applications');
  fs.mkdirSync(applicationsDir, { recursive: true });
  const targetAppBundle = path.join(
    applicationsDir,
    `HTK OAuth Smoke ${process.pid}.app`,
  );
  fs.rmSync(targetAppBundle, { recursive: true, force: true });
  let copy = run('cp', ['-Rc', sourceAppBundle, targetAppBundle]);
  if (copy.status !== 0) {
    copy = run('ditto', [sourceAppBundle, targetAppBundle]);
  }
  if (copy.status !== 0) {
    fail(`Could not copy Electron.app: ${copy.stderr || copy.stdout}`);
  }

  const plist = path.join(targetAppBundle, 'Contents', 'Info.plist');
  const plistBuddy = '/usr/libexec/PlistBuddy';
  const commands = [
    'Delete :CFBundleURLTypes',
    'Add :CFBundleURLTypes array',
    'Add :CFBundleURLTypes:0 dict',
    `Add :CFBundleURLTypes:0:CFBundleURLName string ${bundleId}`,
    'Add :CFBundleURLTypes:0:CFBundleTypeRole string Viewer',
    'Add :CFBundleURLTypes:0:CFBundleURLSchemes array',
    `Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string ${scheme}`,
    `Set :CFBundleIdentifier ${bundleId}`,
  ];
  for (const command of commands) {
    const result = run(plistBuddy, ['-c', command, plist]);
    if (result.status !== 0 && !command.startsWith('Delete ')) {
      fail(`PlistBuddy failed (${command}): ${result.stderr || result.stdout}`);
    }
  }
  // Ad-hoc signature is enough for LaunchServices to accept the test bundle;
  // no real signing identity or notarization is needed.
  const sign = run('codesign', [
    '--force',
    '--deep',
    '--sign',
    '-',
    targetAppBundle,
  ]);
  if (sign.status !== 0) {
    fail(`codesign failed: ${sign.stderr || sign.stdout}`);
  }
  // Register the modified temp bundle with LaunchServices so its
  // CFBundleURLTypes are known before the OS routes the custom scheme.
  const lsregister =
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  if (fs.existsSync(lsregister)) {
    run(lsregister, ['-f', targetAppBundle], { timeout: 15_000 });
  }
  return {
    appBundle: targetAppBundle,
    executable: path.join(targetAppBundle, 'Contents', 'MacOS', 'Electron'),
  };
}

function makeFixtureApp(tempRoot) {
  const fixtureAppDir = path.join(tempRoot, 'fixture-app');
  fs.mkdirSync(fixtureAppDir, { recursive: true });
  fs.writeFileSync(
    path.join(fixtureAppDir, 'package.json'),
    JSON.stringify({
      name: 'htk-oauth-deeplink-smoke-fixture',
      version: '0.0.0',
      main: 'main.cjs',
    }),
  );
  fs.copyFileSync(
    path.join(scriptDir, 'oauth-deeplink-smoke-fixture.cjs'),
    path.join(fixtureAppDir, 'main.cjs'),
  );
  return fixtureAppDir;
}

async function launchFixtureMac(appBundle, fixtureAppDir, configPath) {
  const launch = run('/usr/bin/open', [
    '-n',
    '-a',
    appBundle,
    '--args',
    fixtureAppDir,
    `--oauth-smoke-config=${configPath}`,
  ]);
  if (launch.status !== 0) {
    fail(`Could not launch smoke app: ${launch.stderr || launch.stdout}`);
  }
}

function stopFixture(config, pid) {
  try {
    fs.writeFileSync(config.quitFile, 'quit');
  } catch {
    // Best effort.
  }
  if (pid) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
}

async function runScenario({
  name,
  mode,
  scheme,
  appBundle,
  executable,
  fixtureAppDir,
  tempRoot,
}) {
  const dir = path.join(tempRoot, `scenario-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const state = `state-${name}-${process.pid}-${Date.now()}`;
  const code = `code-${name}-${process.pid}`;
  const redirectUri = `${scheme}://callback`;
  const config = {
    modulesRoot: appRoot,
    userData: path.join(dir, 'userData'),
    scheme,
    redirectUri,
    authorizationUrl: 'https://provider.invalid/authorize',
    expectedState: state,
    code,
    timeoutMs: 30_000,
    readyFile: path.join(dir, 'ready.json'),
    resultFile: path.join(dir, 'result.json'),
    cleanupFile: path.join(dir, 'cleanup.json'),
    eventsFile: path.join(dir, 'events.ndjson'),
    quitFile: path.join(dir, 'quit'),
  };
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  let pid = null;
  try {
    await launchFixtureMac(appBundle, fixtureAppDir, configPath);
    await waitFor(
      () => fs.existsSync(config.readyFile),
      25_000,
      `${name}: fixture ready file`,
    );
    const ready = readJsonIfExists(config.readyFile);
    if (!ready?.ok) {
      fail(`${name}: fixture failed to start: ${JSON.stringify(ready)}`);
    }
    pid = ready.pid;
    if (ready.registered !== true) {
      log(`WARN [${name}] app.isDefaultProtocolClient reported false; relying on real OS delivery to verify registration`);
    } else {
      log(`PASS [${name}] temp app registered ${scheme}:// (pid ${pid})`);
    }

    if (mode === 'open-url') {
      // Real LaunchServices delivery: malformed/non-matching URL is ignored.
      const wrongTarget = `${scheme}://other?code=bad&state=${encodeURIComponent(state)}`;
      const wrongOpen = run('/usr/bin/open', [wrongTarget], { timeout: 15_000 });
      if (wrongOpen.status !== 0) {
        fail(`${name}: macOS open failed for non-matching URL: ${wrongOpen.stderr}`);
      }
      await sleep(250);
      // Real LaunchServices click-through: the OS routes the callback URL to
      // the registered temp app, which delivers it to the OAuth dispatcher.
      const callbackUrl = `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
      const callbackOpen = run('/usr/bin/open', [callbackUrl], {
        timeout: 15_000,
      });
      if (callbackOpen.status !== 0) {
        fail(`${name}: macOS open failed for callback URL: ${callbackOpen.stderr}`);
      }
    } else if (mode === 'second-instance') {
      const callbackUrl = `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
      const child = spawn(
        executable,
        [
          fixtureAppDir,
          `--oauth-smoke-config=${configPath}`,
          '--ignored-flag',
          callbackUrl,
        ],
        { stdio: 'ignore' },
      );
      const exited = await Promise.race([
        new Promise((resolve) => child.once('exit', () => resolve(true))),
        sleep(10_000).then(() => false),
      ]);
      if (!exited) {
        child.kill('SIGTERM');
        fail(`${name}: second fixture process did not exit after forwarding`);
      }
    } else {
      fail(`${name}: unknown mode ${mode}`);
    }

    await waitFor(
      () => fs.existsSync(config.resultFile),
      15_000,
      `${name}: callback result`,
    );
    const result = readJsonIfExists(config.resultFile);
    if (!result?.ok) {
      fail(`${name}: callback failed: ${JSON.stringify(result)}`);
    }
    if (
      result.result?.code !== code ||
      result.result?.state !== state ||
      result.result?.redirectUri !== redirectUri
    ) {
      fail(`${name}: unexpected callback result ${JSON.stringify(result)}`);
    }
    if (result.duplicateHandled !== false) {
      fail(`${name}: duplicate callback should not be handled twice`);
    }
    log(
      `PASS [${name}] ${mode === 'open-url' ? 'OS open <url> -> open-url' : 'second process argv -> second-instance'} delivered code/state`,
    );

    await waitFor(
      () => fs.existsSync(config.cleanupFile),
      5_000,
      `${name}: cleanup check`,
    );
    const eventsBeforeCleanup = readEvents(config.eventsFile);
    const unregisterEvents = eventsBeforeCleanup.filter(
      (event) => event.type === 'unregister-protocol',
    );
    if (unregisterEvents.length === 0) {
      fail(`${name}: dispatcher did not call removeAsDefaultProtocolClient`);
    }
    if (unregisterEvents.some((event) => event.removed !== true)) {
      fail(
        `${name}: removeAsDefaultProtocolClient returned false: ${JSON.stringify(unregisterEvents)}`,
      );
    }
    // After cleanup the dispatcher has no pending session, so any further OS
    // delivery must not be handled as an active callback.
    const callbackUrl = callbackUrlFor(state, redirectUri, code);
    const afterCleanupOpen = run('/usr/bin/open', [callbackUrl], {
      timeout: 15_000,
    });
    await sleep(300);
    const eventsAfterCleanup = readEvents(config.eventsFile);
    const handledBeforeCleanup = eventsBeforeCleanup.filter(
      (event) => event.type === 'open-url' && event.handled === true,
    ).length;
    const handledAfterCleanup = eventsAfterCleanup.filter(
      (event) => event.type === 'open-url' && event.handled === true,
    ).length;
    if (handledAfterCleanup > handledBeforeCleanup) {
      fail(`${name}: callback was still handled after cleanup`);
    }
    log(
      `PASS [${name}] protocol unregister called (removeAsDefaultProtocolClient=true; post-cleanup open status ${afterCleanupOpen.status}, no active callback)`,
    );

    const events = readEvents(config.eventsFile);
    if (mode === 'open-url') {
      const openEvents = events.filter((event) => event.type === 'open-url');
      if (!openEvents.some((event) => event.handled === false)) {
        fail(`${name}: expected non-matching OS URL to be ignored`);
      }
      if (!openEvents.some((event) => event.handled === true)) {
        fail(`${name}: expected matching OS URL to be handled`);
      }
    } else {
      const secondEvents = events.filter((event) => event.type === 'second-instance');
      if (
        !secondEvents.some(
          (event) => event.handledUrl === callbackUrlFor(state, redirectUri, code),
        )
      ) {
        fail(`${name}: second-instance did not dispatch callback URL`);
      }
    }
  } finally {
    stopFixture(config, pid);
    await sleep(150);
  }
}

function callbackUrlFor(state, redirectUri, code) {
  return `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
}

async function main() {
  requirePreconditions();
  if (process.platform !== 'darwin') {
    fail(
      `This OS-level click-through harness currently automates macOS LaunchServices (open-url + second-instance). Current platform: ${process.platform}. Unit tests cover Windows/Linux argv and registration logic.`,
    );
  }
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'htk-oauth-deeplink-smoke-'),
  );
  const scheme = `htk-oauth-smoke-${process.pid}`;
  const bundleId = `tools.htk.oauth-smoke.${process.pid}`;
  let installedAppBundle = null;
  log(`Smoke temp root: ${tempRoot}`);
  log(`Isolated scheme: ${scheme}:// (bundle ${bundleId})`);
  try {
    const prepared = prepareMacApp(tempRoot, scheme, bundleId);
    const { appBundle, executable } = prepared;
    installedAppBundle = appBundle;
    log('PASS [setup] copied + Info.plist URL scheme + ad-hoc signed temp Electron app');
    const fixtureAppDir = makeFixtureApp(tempRoot);
    await runScenario({
      name: 'open-url',
      mode: 'open-url',
      scheme,
      appBundle,
      executable,
      fixtureAppDir,
      tempRoot,
    });
    await runScenario({
      name: 'second-instance',
      mode: 'second-instance',
      scheme,
      appBundle,
      executable,
      fixtureAppDir,
      tempRoot,
    });
    log('PASS: real OS deep-link click-through smoke completed');
  } finally {
    // Remove LaunchServices registration and the temp app bundle.
    const lsregister =
      '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
    if (installedAppBundle) {
      if (fs.existsSync(lsregister)) {
        try {
          run(lsregister, ['-u', installedAppBundle], { timeout: 10_000 });
        } catch {
          // Best effort.
        }
      }
      try {
        fs.rmSync(installedAppBundle, { recursive: true, force: true });
      } catch {
        // Best effort.
      }
    }
    if (!keepTemp) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } else {
      log(`Kept temp root: ${tempRoot}`);
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
