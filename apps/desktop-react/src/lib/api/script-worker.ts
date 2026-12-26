/**
 * Dedicated Web Worker that executes API scripts away from the renderer.
 *
 * The worker has no DOM, no Electron preload APIs and no direct network
 * access. User scripts are compiled by dynamic-importing a Blob module (no
 * eval / unsafe-eval required) and all HTTP work is relayed to the renderer
 * over the RPC protocol handled by script-runner.ts.
 */
import {
  API_SCRIPT_DEFAULT_TIMEOUT_MS,
  runApiScripts,
  type ApiScriptRunInput,
  type ApiScriptRunResult,
  type ScriptEvaluator,
  type ScriptHttpResponseData,
} from './scripts';
import { buildScriptModuleSource } from './script-worker-source';
import { ScriptBuffer } from './script-buffer';

type RpcMethod = 'sendRequest' | 'runRequest';

interface WorkerScope {
  postMessage: (message: unknown) => void;
  addEventListener: (type: string, listener: (event: { data: unknown }) => void) => void;
  fetch?: unknown;
  XMLHttpRequest?: unknown;
  WebSocket?: unknown;
  EventSource?: unknown;
  navigator?: { sendBeacon?: unknown };
}

interface RunMessageInput extends Omit<ApiScriptRunInput, 'sendRequest' | 'runRequest' | 'evaluate'> {
  hasRunRequest: boolean;
}

const scope = self as unknown as WorkerScope;
const postToHost = scope.postMessage.bind(scope);

function lockGlobal(name: string, value: unknown): void {
  try {
    Object.defineProperty(scope, name, {
      value,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    try {
      (scope as unknown as Record<string, unknown>)[name] = value;
    } catch {
      // Best-effort hardening.
    }
  }
}

function denyApi(name: string): () => never {
  return () => {
    throw new Error(`${name} is disabled in the API script sandbox.`);
  };
}

// Capture and remove ambient worker APIs before any user code runs.
lockGlobal('postMessage', denyApi('postMessage'));
lockGlobal('close', denyApi('close'));
lockGlobal('importScripts', denyApi('importScripts'));
lockGlobal('fetch', denyApi('fetch'));
lockGlobal('Buffer', ScriptBuffer);
lockGlobal('XMLHttpRequest', undefined);
lockGlobal('WebSocket', undefined);
lockGlobal('EventSource', undefined);
if (scope.navigator && typeof scope.navigator === 'object') {
  try {
    Object.defineProperty(scope.navigator, 'sendBeacon', {
      value: denyApi('sendBeacon'),
      configurable: false,
      writable: false,
    });
  } catch {
    // Ignore read-only navigator.
  }
}

let activeRunId = '';
let rpcSequence = 0;
const pendingRpc = new Map<
  number,
  { resolve: (value: ScriptHttpResponseData) => void; reject: (error: Error) => void }
>();

function rpcCall(method: RpcMethod, args: unknown[]): Promise<ScriptHttpResponseData> {
  return new Promise((resolve, reject) => {
    const id = ++rpcSequence;
    pendingRpc.set(id, { resolve, reject });
    try {
      postToHost({ type: 'rpc', runId: activeRunId, id, method, args });
    } catch (error) {
      pendingRpc.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Execute user source without eval: import a tiny Blob module exporting an
 * async function whose parameters are the runtime API objects. Top-level
 * await and return are naturally supported.
 */
const evaluateInWorker: ScriptEvaluator = async (source, paramNames, args) => {
  if (
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new Error('The script sandbox is not available in this worker.');
  }
  const wrapped = buildScriptModuleSource(source, paramNames);
  const url = URL.createObjectURL(new Blob([wrapped], { type: 'text/javascript' }));
  try {
    const module = (await import(/* @vite-ignore */ url)) as {
      default?: (...values: unknown[]) => unknown;
    };
    if (typeof module.default !== 'function') {
      throw new Error('Script did not initialize in the sandbox.');
    }
    await module.default(...args);
  } finally {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke failures.
    }
  }
};

async function handleRun(message: Record<string, unknown>): Promise<void> {
  const runId = String(message['runId'] ?? '');
  activeRunId = runId;
  const timeoutMs = Math.max(
    1,
    Number(message['timeoutMs']) || API_SCRIPT_DEFAULT_TIMEOUT_MS,
  );
  const inputPayload = message['input'] as RunMessageInput | undefined;
  if (!inputPayload || typeof inputPayload !== 'object') {
    postToHost({ type: 'fatal', runId, error: 'Script worker received no input.' });
    return;
  }
  const { hasRunRequest, ...rest } = inputPayload;
  const input: ApiScriptRunInput = {
    ...rest,
    sendRequest: (request) => rpcCall('sendRequest', [request]),
    ...(hasRunRequest
      ? {
          runRequest: (id: string, variables?: Record<string, unknown>) =>
            rpcCall('runRequest', [id, variables]),
        }
      : {}),
    evaluate: evaluateInWorker,
    timeoutMs,
  };
  try {
    const result: ApiScriptRunResult = await runApiScripts(input, {
      onLog: (entry) => postToHost({ type: 'log', runId, entry }),
      onTest: (testResult) => postToHost({ type: 'test', runId, result: testResult }),
    });
    postToHost({ type: 'done', runId, result });
  } catch (error) {
    postToHost({
      type: 'fatal',
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

scope.addEventListener('message', (event) => {
  const message = event.data as Record<string, unknown> | null;
  if (!message || typeof message !== 'object') return;
  if (message['type'] === 'rpc-response') {
    const id = Number(message['id']);
    const pending = pendingRpc.get(id);
    if (!pending) return;
    pendingRpc.delete(id);
    if (message['ok']) {
      pending.resolve(message['result'] as ScriptHttpResponseData);
    } else {
      pending.reject(new Error(String(message['error'] ?? 'Script request failed.')));
    }
    return;
  }
  if (message['type'] === 'run') {
    void handleRun(message);
  }
});
