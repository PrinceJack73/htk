/**
 * Host-side runner for API scripts.
 *
 * In the browser/Electron renderer scripts run inside a dedicated Web Worker
 * with a hard timeout and cancellation via worker termination. In Node
 * (vitest) or environments without Worker/Blob support we run the same worker
 * protocol inside a Node worker_thread, which can also be hard-terminated when
 * a synchronous infinite loop (or an async hang) exceeds its deadline. Only
 * `forceInProcess` opts into the cooperative in-process runtime, which cannot
 * interrupt a synchronous infinite loop.
 */
import type { ApiTestResult } from './assertions';
import { SCRIPT_CANCELLED_MESSAGE } from './cancellation';
import {
  API_SCRIPT_DEFAULT_TIMEOUT_MS,
  runApiScripts,
  type ApiScriptLogEntry,
  type ApiScriptRunInput,
  type ApiScriptRunResult,
  type ScriptHttpResponseData,
  type ScriptSendRequest,
} from './scripts';
import { createNodeScriptWorkerTransport } from './script-node-runner';

export interface RunApiScriptsOptions {
  timeoutMs?: number;
  /** Override the hard worker kill deadline (defaults to timeout + grace). */
  hardTimeoutMs?: number;
  signal?: AbortSignal;
  forceInProcess?: boolean;
  /** Test seam for supplying a fake Worker implementation. */
  createWorker?: () => Worker;
}

export interface ScriptWorkerTransport {
  postMessage: (message: unknown) => void;
  terminate: () => void;
  onMessage: (handler: (data: unknown) => void) => void;
  onError: (handler: (message: string) => void) => void;
}

const MAX_STREAMED_LOGS = 250;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canUseWorker(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  );
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== 'undefined' &&
    Boolean((process as unknown as { versions?: { node?: string } }).versions?.node) &&
    typeof window === 'undefined'
  );
}

function createDefaultWorker(): Worker {
  return new Worker(new URL('./script-worker.ts', import.meta.url), { type: 'module' });
}

function hardTimeoutFor(timeoutMs: number): number {
  const grace = Math.min(500, Math.max(100, Math.floor(timeoutMs / 4)));
  return timeoutMs + grace;
}

function errorResult(
  input: ApiScriptRunInput,
  error: string,
  logs: ApiScriptLogEntry[] = [],
  tests: ApiTestResult[] = [],
): ApiScriptRunResult {
  const entry: ApiScriptLogEntry = {
    level: 'error',
    phase: input.phase,
    scope: input.scripts[0]?.scope ?? 'request',
    scopeName: input.scripts[0]?.name ?? input.request.name,
    requestId: input.info.requestId,
    requestName: input.info.requestName,
    depth: input.depth ?? 0,
    message: error,
  };
  const nextLogs =
    logs.length >= MAX_STREAMED_LOGS || logs.some((log) => log.level === 'error' && log.message === error)
      ? logs
      : [...logs, entry];
  return {
    logs: nextLogs,
    tests,
    error,
    skipped: false,
    request: input.request,
    variables: {
      environment: [],
      collection: [],
      globals: [],
      runtime: [],
      iteration: [],
    },
    nextRequest: { set: false, value: null },
    visualizer: null,
  };
}

async function runInProcess(
  input: ApiScriptRunInput,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ApiScriptRunResult> {
  if (signal?.aborted) return errorResult(input, SCRIPT_CANCELLED_MESSAGE);
  const streamedLogs: ApiScriptLogEntry[] = [];
  const streamedTests: ApiTestResult[] = [];
  const runPromise = runApiScripts(
    { ...input, timeoutMs, ...(signal ? { signal } : {}) },
    {
      onLog: (entry) => {
        if (streamedLogs.length < MAX_STREAMED_LOGS) streamedLogs.push(entry);
      },
      onTest: (result) => streamedTests.push(result),
    },
  );
  if (!signal) return runPromise;
  return new Promise<ApiScriptRunResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(
        errorResult(input, SCRIPT_CANCELLED_MESSAGE, [...streamedLogs], [...streamedTests]),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    runPromise.then(
      (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function createBrowserTransport(options: RunApiScriptsOptions): ScriptWorkerTransport {
  const factory = options.createWorker ?? createDefaultWorker;
  const worker = factory();
  return {
    postMessage: (message) => worker.postMessage(message),
    terminate: () => {
      try {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      } catch {
        // Ignore terminate errors.
      }
    },
    onMessage: (handler) => {
      worker.onmessage = (event: MessageEvent) => handler(event.data);
    },
    onError: (handler) => {
      worker.onerror = (event: ErrorEvent) =>
        handler(event.message || 'Script worker failed.');
    },
  };
}

function runInScriptWorker(
  input: ApiScriptRunInput,
  timeoutMs: number,
  options: RunApiScriptsOptions,
  createTransport: () => ScriptWorkerTransport | Promise<ScriptWorkerTransport>,
): Promise<ApiScriptRunResult> {
  return new Promise<ApiScriptRunResult>((resolve) => {
    let settled = false;
    let transport: ScriptWorkerTransport | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const streamedLogs: ApiScriptLogEntry[] = [];
    const streamedTests: ApiTestResult[] = [];

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener('abort', onAbort);
      if (transport) {
        transport.terminate();
        transport = null;
      }
    };
    const finish = (result: ApiScriptRunResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const fail = (message: string) =>
      finish(errorResult(input, message, [...streamedLogs], [...streamedTests]));

    if (options.signal?.aborted) {
      resolve(errorResult(input, SCRIPT_CANCELLED_MESSAGE));
      return;
    }

    const runId = `script_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const {
      sendRequest: _sendRequest,
      runRequest: _runRequest,
      evaluate: _evaluate,
      signal: _signal,
      ...rest
    } = input;
    const serializable = {
      ...rest,
      hasRunRequest: typeof input.runRequest === 'function',
    };

    const handleMessage = (data: unknown) => {
      if (settled) return;
      const message = data as Record<string, unknown> | null;
      if (!message || typeof message !== 'object') return;
      if (message['runId'] !== runId) return;
      switch (message['type']) {
        case 'log': {
          const entry = message['entry'] as ApiScriptLogEntry | undefined;
          if (entry && streamedLogs.length < MAX_STREAMED_LOGS) streamedLogs.push(entry);
          return;
        }
        case 'test': {
          const testResult = message['result'] as ApiTestResult | undefined;
          if (testResult && typeof testResult === 'object') streamedTests.push(testResult);
          return;
        }
        case 'rpc': {
          const rpcId = Number(message['id']);
          const method = String(message['method'] ?? '');
          const args = Array.isArray(message['args']) ? (message['args'] as unknown[]) : [];
          const respond = (
            ok: boolean,
            payload: { result?: ScriptHttpResponseData; error?: string },
          ) => {
            if (settled || !transport) return;
            try {
              transport.postMessage({
                type: 'rpc-response',
                runId,
                id: rpcId,
                ok,
                ...payload,
              });
            } catch {
              // Worker may already have been terminated.
            }
          };
          let operation: Promise<ScriptHttpResponseData>;
          if (method === 'sendRequest') {
            operation = Promise.resolve().then(() =>
              input.sendRequest(args[0] as ScriptSendRequest),
            );
          } else if (method === 'runRequest') {
            if (!input.runRequest) {
              respond(false, { error: 'runRequest() is not available here.' });
              return;
            }
            operation = Promise.resolve().then(() =>
              input.runRequest!(
                String(args[0] ?? ''),
                args[1] && typeof args[1] === 'object'
                  ? (args[1] as Record<string, unknown>)
                  : undefined,
              ),
            );
          } else {
            respond(false, { error: `Unknown script RPC method "${method}".` });
            return;
          }
          operation.then(
            (result) => respond(true, { result }),
            (error) => respond(false, { error: describeError(error) }),
          );
          return;
        }
        case 'done': {
          const result = message['result'] as ApiScriptRunResult | undefined;
          if (result && typeof result === 'object') finish(result);
          else fail('The script worker returned an invalid result.');
          return;
        }
        case 'fatal': {
          fail(String(message['error'] ?? 'Script worker failed.'));
          return;
        }
        default:
          return;
      }
    };

    const start = (nextTransport: ScriptWorkerTransport) => {
      if (settled) {
        nextTransport.terminate();
        return;
      }
      if (options.signal?.aborted) {
        nextTransport.terminate();
        resolve(errorResult(input, SCRIPT_CANCELLED_MESSAGE));
        return;
      }
      transport = nextTransport;
      transport.onMessage(handleMessage);
      transport.onError((message) => fail(message));
      onAbort = () => fail(SCRIPT_CANCELLED_MESSAGE);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const hardTimeoutMs = Math.max(
        1,
        Math.trunc(options.hardTimeoutMs ?? hardTimeoutFor(timeoutMs)),
      );
      timer = setTimeout(() => {
        fail(`Script timed out after ${timeoutMs} ms and was stopped.`);
      }, hardTimeoutMs);
      try {
        transport.postMessage({ type: 'run', runId, timeoutMs, input: serializable });
      } catch (error) {
        fail(describeError(error));
      }
    };

    let pending: ScriptWorkerTransport | Promise<ScriptWorkerTransport>;
    try {
      pending = createTransport();
    } catch (error) {
      fail(describeError(error));
      return;
    }
    if (pending && typeof (pending as Promise<ScriptWorkerTransport>).then === 'function') {
      (pending as Promise<ScriptWorkerTransport>).then(start, (error) =>
        fail(describeError(error)),
      );
    } else {
      start(pending as ScriptWorkerTransport);
    }
  });
}

function runInWorker(
  input: ApiScriptRunInput,
  timeoutMs: number,
  options: RunApiScriptsOptions,
): Promise<ApiScriptRunResult> {
  return runInScriptWorker(input, timeoutMs, options, () =>
    createBrowserTransport(options),
  );
}

function runInNodeWorker(
  input: ApiScriptRunInput,
  timeoutMs: number,
  options: RunApiScriptsOptions,
): Promise<ApiScriptRunResult> {
  return runInScriptWorker(input, timeoutMs, options, () =>
    createNodeScriptWorkerTransport(),
  );
}

export async function runApiScriptsIsolated(
  input: ApiScriptRunInput,
  options: RunApiScriptsOptions = {},
): Promise<ApiScriptRunResult> {
  const timeoutMs = Math.max(
    1,
    Math.trunc(options.timeoutMs ?? input.timeoutMs ?? API_SCRIPT_DEFAULT_TIMEOUT_MS),
  );
  const useBrowserWorker =
    !options.forceInProcess && (Boolean(options.createWorker) || canUseWorker());
  if (useBrowserWorker) return runInWorker(input, timeoutMs, options);
  if (!options.forceInProcess && isNodeRuntime()) {
    return runInNodeWorker(input, timeoutMs, options);
  }
  return runInProcess(input, timeoutMs, options.signal);
}
