/**
 * Host-side runner for API scripts.
 *
 * In the browser/Electron renderer scripts run inside a dedicated Web Worker
 * with a hard timeout and cancellation via worker termination. In Node
 * (vitest) or environments without Worker/Blob support we fall back to the
 * in-process runtime, which keeps cooperative timeouts (async hangs) but
 * cannot interrupt a synchronous infinite loop.
 */
import type { ApiTestResult } from './assertions';
import {
  API_SCRIPT_DEFAULT_TIMEOUT_MS,
  runApiScripts,
  type ApiScriptLogEntry,
  type ApiScriptRunInput,
  type ApiScriptRunResult,
  type ScriptHttpResponseData,
  type ScriptSendRequest,
} from './scripts';

export interface RunApiScriptsOptions {
  timeoutMs?: number;
  /** Override the hard worker kill deadline (defaults to timeout + grace). */
  hardTimeoutMs?: number;
  signal?: AbortSignal;
  forceInProcess?: boolean;
  /** Test seam for supplying a fake Worker implementation. */
  createWorker?: () => Worker;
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
  if (signal?.aborted) return errorResult(input, 'Script was cancelled.');
  const runPromise = runApiScripts({ ...input, timeoutMs });
  if (!signal) return runPromise;
  return new Promise<ApiScriptRunResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(errorResult(input, 'Script was cancelled.'));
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

function runInWorker(
  input: ApiScriptRunInput,
  timeoutMs: number,
  options: RunApiScriptsOptions,
): Promise<ApiScriptRunResult> {
  return new Promise<ApiScriptRunResult>((resolve) => {
    let settled = false;
    let worker: Worker | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const streamedLogs: ApiScriptLogEntry[] = [];
    const streamedTests: ApiTestResult[] = [];

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener('abort', onAbort);
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        try {
          worker.terminate();
        } catch {
          // Ignore terminate errors.
        }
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
      resolve(errorResult(input, 'Script was cancelled.'));
      return;
    }

    try {
      const factory = options.createWorker ?? createDefaultWorker;
      worker = factory();
      const runId = `script_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const { sendRequest: _sendRequest, runRequest: _runRequest, evaluate: _evaluate, ...rest } = input;
      const serializable = {
        ...rest,
        hasRunRequest: typeof input.runRequest === 'function',
      };

      worker.onmessage = (event: MessageEvent) => {
        if (settled) return;
        const data = event.data as Record<string, unknown> | null;
        if (!data || typeof data !== 'object') return;
        if (data['runId'] !== runId) return;
        switch (data['type']) {
          case 'log': {
            const entry = data['entry'] as ApiScriptLogEntry | undefined;
            if (entry && streamedLogs.length < MAX_STREAMED_LOGS) streamedLogs.push(entry);
            return;
          }
          case 'test': {
            const testResult = data['result'] as ApiTestResult | undefined;
            if (testResult && typeof testResult === 'object') streamedTests.push(testResult);
            return;
          }
          case 'rpc': {
            const rpcId = Number(data['id']);
            const method = String(data['method'] ?? '');
            const args = Array.isArray(data['args']) ? (data['args'] as unknown[]) : [];
            const respond = (
              ok: boolean,
              payload: { result?: ScriptHttpResponseData; error?: string },
            ) => {
              if (settled || !worker) return;
              try {
                worker.postMessage({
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
            const result = data['result'] as ApiScriptRunResult | undefined;
            if (result && typeof result === 'object') finish(result);
            else fail('The script worker returned an invalid result.');
            return;
          }
          case 'fatal': {
            fail(String(data['error'] ?? 'Script worker failed.'));
            return;
          }
          default:
            return;
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        fail(event.message || 'Script worker failed.');
      };
      onAbort = () => fail('Script was cancelled.');
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const hardTimeoutMs = Math.max(
        1,
        Math.trunc(options.hardTimeoutMs ?? hardTimeoutFor(timeoutMs)),
      );
      timer = setTimeout(() => {
        fail(`Script timed out after ${timeoutMs} ms and was stopped.`);
      }, hardTimeoutMs);
      worker.postMessage({ type: 'run', runId, timeoutMs, input: serializable });
    } catch (error) {
      fail(describeError(error));
    }
  });
}

export async function runApiScriptsIsolated(
  input: ApiScriptRunInput,
  options: RunApiScriptsOptions = {},
): Promise<ApiScriptRunResult> {
  const timeoutMs = Math.max(
    1,
    Math.trunc(options.timeoutMs ?? input.timeoutMs ?? API_SCRIPT_DEFAULT_TIMEOUT_MS),
  );
  const useWorker = !options.forceInProcess && (Boolean(options.createWorker) || canUseWorker());
  if (!useWorker) return runInProcess(input, timeoutMs, options.signal);
  return runInWorker(input, timeoutMs, options);
}
