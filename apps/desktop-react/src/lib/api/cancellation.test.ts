import { describe, expect, it, vi } from 'vitest';
import { makeNewRequest } from '../api-model';
import {
  CancellationController,
  RequestCancelledError,
  awaitAbortable,
} from './cancellation';
import { runApiScriptsIsolated } from './script-runner';
import type { ApiScriptRunInput } from './scripts';

function scriptInput(partial: Partial<ApiScriptRunInput> = {}): ApiScriptRunInput {
  return {
    phase: 'pre-request',
    scripts: [{ scope: 'request', name: 'Run', source: 'console.log("hi");' }],
    request: {
      ...makeNewRequest('Run', { method: 'GET', url: 'https://api.test/x' }),
      id: 'req_1',
    },
    variables: {
      environment: null,
      collection: {},
      globals: {},
      request: {},
      runtime: {},
      iteration: {},
    },
    info: {
      requestId: 'req_1',
      requestName: 'Run',
      iteration: 1,
      iterationCount: 1,
      location: ['Collection', 'Run'],
    },
    sendRequest: vi.fn(async () => ({
      status: 200,
      headers: [],
      bodyBase64: '',
      durationMs: 1,
    })),
    ...partial,
  };
}

describe('API cancellation helpers', () => {
  it('cancels a direct send promptly and notifies the host once', async () => {
    const hostCancel = vi.fn();
    const controller = new AbortController();
    const pendingSend = new Promise<never>(() => undefined);
    const started = Date.now();
    const pending = awaitAbortable(pendingSend, controller.signal, hostCancel);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(RequestCancelledError);
    await expect(pending).rejects.toThrow('Request was cancelled.');
    expect(hostCancel).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(200);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const alreadyCancel = vi.fn();
    await expect(
      awaitAbortable(Promise.resolve('late'), alreadyAborted.signal, alreadyCancel),
    ).rejects.toBeInstanceOf(RequestCancelledError);
    expect(alreadyCancel).toHaveBeenCalledTimes(1);
  });

  it('resolves normally when the operation settles before cancellation', async () => {
    const controller = new AbortController();
    const onAbort = vi.fn();
    await expect(
      awaitAbortable(Promise.resolve('ok'), controller.signal, onAbort),
    ).resolves.toBe('ok');
    controller.abort();
    expect(onAbort).not.toHaveBeenCalled();
  });

  it('tracks active sends and resets cancellation state cleanly', async () => {
    const tracker = new CancellationController();
    expect(tracker.activeSignal).toBeNull();
    const first = tracker.begin();
    expect(tracker.activeSignal).toBe(first.signal);
    expect(tracker.cancel()).toBe(true);
    expect(first.signal.aborted).toBe(true);
    expect(tracker.cancel()).toBe(false);
    expect(tracker.activeSignal).toBeNull();
    tracker.end(first);
    expect(tracker.activeSignal).toBeNull();

    const second = tracker.begin();
    expect(second.signal.aborted).toBe(false);
    expect(tracker.activeSignal).toBe(second.signal);
    const third = tracker.begin();
    expect(second.signal.aborted).toBe(true);
    expect(third.signal.aborted).toBe(false);
    tracker.end(second);
    expect(tracker.activeSignal).toBe(third.signal);
    tracker.abort();
    expect(third.signal.aborted).toBe(true);
    expect(tracker.activeSignal).toBeNull();
  });

  it('hard-kills a running script loop worker and returns a cancelled result', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const promise = runApiScriptsIsolated(
      scriptInput({
        scripts: [{ scope: 'request', name: 'Loop', source: 'while (true) {}' }],
      }),
      {
        signal: controller.signal,
        timeoutMs: 5_000,
        hardTimeoutMs: 10_000,
      },
    );
    setTimeout(() => controller.abort(), 80);
    const result = await promise;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.error).toBe('Script was cancelled.');
    expect(result.logs[result.logs.length - 1]?.message).toBe('Script was cancelled.');
  });

  it('cancels a nested runRequest chain while the nested RPC is pending', async () => {
    const controller = new AbortController();
    const runRequest = vi.fn(() => new Promise<never>(() => undefined));
    const started = Date.now();
    const promise = runApiScriptsIsolated(
      scriptInput({
        runRequest,
        scripts: [
          {
            scope: 'request',
            name: 'Chain',
            source: `
              console.log('before nested');
              await rq.execution.runRequest('req_b');
              console.log('after nested');
            `,
          },
        ],
      }),
      {
        signal: controller.signal,
        timeoutMs: 5_000,
        hardTimeoutMs: 10_000,
      },
    );
    await vi.waitFor(() => expect(runRequest).toHaveBeenCalledTimes(1));
    controller.abort();
    const result = await promise;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.error).toBe('Script was cancelled.');
    expect(result.logs.map((entry) => entry.message)).toEqual([
      'before nested',
      'Script was cancelled.',
    ]);
  });
});
