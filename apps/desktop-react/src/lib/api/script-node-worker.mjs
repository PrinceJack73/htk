/**
 * Dedicated Node worker thread that executes API scripts for the Node/vitest
 * fallback (when no browser Web Worker API is available).
 *
 * The worker loads the TypeScript script runtime with Node's synchronous
 * module hooks and the bundled oXC transform, then speaks the same message
 * protocol as script-worker.ts. The host can terminate the thread at any time,
 * which interrupts even a synchronous infinite loop in user code.
 */
import { parentPort } from 'node:worker_threads';
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';

const TS_EXTENSION = /\.[A-Za-z0-9]+$/;

function resolveSourceFile(specifier, parentURL) {
  if (!parentURL) return null;
  const candidates = TS_EXTENSION.test(specifier)
    ? [specifier]
    : [specifier, `${specifier}.ts`, `${specifier}.tsx`, `${specifier}/index.ts`];
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate, parentURL);
      if (fs.existsSync(fileURLToPath(url))) {
        return { url: url.href, shortCircuit: true };
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

const APP_ROOT_URL = new URL('../../../', import.meta.url);
const ALIAS_ROOTS = [
  ['@/', new URL('./src/', APP_ROOT_URL)],
  ['@shared/', new URL('./shared/', APP_ROOT_URL)],
];

let sandboxImportsLocked = false;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (sandboxImportsLocked) {
      throw new Error('Dynamic imports are disabled in the API script sandbox.');
    }
    for (const [prefix, root] of ALIAS_ROOTS) {
      if (specifier.startsWith(prefix)) {
        const resolved = resolveSourceFile(
          specifier.slice(prefix.length),
          root.href,
        );
        if (resolved) return resolved;
      }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !TS_EXTENSION.test(specifier)
    ) {
      const resolved = resolveSourceFile(specifier, context.parentURL);
      if (resolved) return resolved;
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file://') && url.endsWith('.ts')) {
      const filename = fileURLToPath(url);
      const source = fs.readFileSync(filename, 'utf8');
      const result = transformSync(filename, source, { lang: 'ts' });
      return { format: 'module', source: result.code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const earlyMessages = [];
let handleMessage = null;
if (parentPort) {
  parentPort.on('message', (message) => {
    if (handleMessage) handleMessage(message);
    else earlyMessages.push(message);
  });
}

const {
  API_SCRIPT_DEFAULT_TIMEOUT_MS,
  runApiScripts,
} = await import('./scripts.ts');
const { ScriptBuffer } = await import('./script-buffer.ts');
sandboxImportsLocked = true;

// Remove host process reachability through constructor chains/global lookups.
// The worker is disposable and the script runtime no longer needs `process`
// after its modules are loaded.
try {
  delete globalThis.process;
} catch {
  // Fall through to defineProperty below.
}
try {
  Object.defineProperty(globalThis, 'process', {
    value: undefined,
    writable: false,
    configurable: false,
  });
} catch {
  // Best-effort hardening.
}

const post = (message) => {
  try {
    parentPort?.postMessage(message);
  } catch {
    // The host may have terminated this worker already.
  }
};

// Replace Node's Buffer with the sandbox-safe implementation, then deny
// ambient network APIs even before user code runs. User scripts receive the
// runtime's fetch shim and sendRequest RPC instead; these globals exist only
// so constructor/global access cannot bypass the host-mediated network.
try {
  Object.defineProperty(globalThis, 'Buffer', {
    value: ScriptBuffer,
    writable: false,
    configurable: false,
  });
} catch {
  // Best-effort hardening.
}
for (const name of ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']) {
  try {
    Object.defineProperty(globalThis, name, {
      value: undefined,
      writable: false,
      configurable: false,
    });
  } catch {
    try {
      globalThis[name] = undefined;
    } catch {
      // Best-effort hardening.
    }
  }
}
try {
  if (globalThis.navigator && 'sendBeacon' in globalThis.navigator) {
    Object.defineProperty(globalThis.navigator, 'sendBeacon', {
      value: () => {
        throw new Error('sendBeacon is disabled in the API script sandbox.');
      },
      writable: false,
      configurable: false,
    });
  }
} catch {
  // Ignore read-only navigator.
}

let activeRunId = '';
let rpcSequence = 0;
const pendingRpc = new Map();

function rpcCall(method, args) {
  return new Promise((resolve, reject) => {
    if (!parentPort) {
      reject(new Error('The script worker is not connected to a host.'));
      return;
    }
    const id = ++rpcSequence;
    pendingRpc.set(id, { resolve, reject });
    try {
      post({ type: 'rpc', runId: activeRunId, id, method, args });
    } catch (error) {
      pendingRpc.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

handleMessage = (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'rpc-response') {
    const id = Number(message.id);
    const pending = pendingRpc.get(id);
    if (!pending) return;
    pendingRpc.delete(id);
    if (message.ok) pending.resolve(message.result);
    else pending.reject(new Error(String(message.error ?? 'Script request failed.')));
    return;
  }
  if (message.type === 'run') {
    void handleRun(message);
  }
};
for (const message of earlyMessages.splice(0)) handleMessage(message);

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const SHADOWED_GLOBALS = [
  'process',
  'require',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'global',
  'globalThis',
];

/**
 * Compile user source as an async function so top-level await and return work.
 * Node globals are shadowed to keep user scripts on the runtime API surface;
 * the worker itself is disposable and hard-terminated by the host on
 * timeout/cancellation.
 */
async function evaluate(source, paramNames, args) {
  const shadowed = SHADOWED_GLOBALS.filter((name) => !paramNames.includes(name));
  const fn = new AsyncFunction(
    ...paramNames,
    ...shadowed,
    `"use strict";\n${source}\n//# sourceURL=htk-api-script.js\n`,
  );
  await fn(...args, ...shadowed.map(() => undefined));
}

async function handleRun(message) {
  const runId = String(message.runId ?? '');
  activeRunId = runId;
  const timeoutMs = Math.max(
    1,
    Number(message.timeoutMs) || API_SCRIPT_DEFAULT_TIMEOUT_MS,
  );
  const inputPayload = message.input;
  if (!inputPayload || typeof inputPayload !== 'object') {
    post({ type: 'fatal', runId, error: 'Script worker received no input.' });
    return;
  }
  const { hasRunRequest, ...rest } = inputPayload;
  const input = {
    ...rest,
    timeoutMs,
    sendRequest: (request) => rpcCall('sendRequest', [request]),
    ...(hasRunRequest
      ? {
          runRequest: (id, variables) =>
            rpcCall('runRequest', [id, variables]),
        }
      : {}),
    evaluate,
  };
  try {
    const result = await runApiScripts(input, {
      onLog: (entry) => post({ type: 'log', runId, entry }),
      onTest: (testResult) => post({ type: 'test', runId, result: testResult }),
    });
    post({ type: 'done', runId, result });
  } catch (error) {
    post({
      type: 'fatal',
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
