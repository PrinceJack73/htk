import { describe, expect, it, vi } from 'vitest';
import type { ApiSendResponse } from '@shared/contract';
import { makeNewRequest, parseCollection, type RequestModel } from '../api-model';
import { utf8ToBase64 } from './encoding';
import { initialScriptRunRequestChain, type ApiScriptRunInput, type ApiScriptRunResult } from './scripts';
import { executeScriptSavedRequest } from './script-run-request';
import { runApiScriptsIsolated } from './script-runner';

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  posted: Record<string, unknown>[] = [];
  terminated = 0;

  postMessage(message: unknown): void {
    this.posted.push(message as Record<string, unknown>);
  }

  terminate(): void {
    this.terminated++;
  }

  receive(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  runMessage(): Record<string, unknown> {
    const message = this.posted.find((entry) => entry['type'] === 'run');
    if (!message) throw new Error('No run message posted to worker.');
    return message;
  }
}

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

function doneResult(input: ApiScriptRunInput): ApiScriptRunResult {
  return {
    logs: [],
    tests: [],
    error: null,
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

function collectionWithSavedRequests() {
  return parseCollection({
    id: 'col_1',
    name: 'Saved',
    updatedAtUnixMs: 1,
    document: JSON.stringify({
      version: 3,
      id: 'col_1',
      name: 'Saved',
      items: [
        {
          type: 'request',
          id: 'req_a',
          name: 'A',
          url: 'https://api.test/a',
          scripts: { preRequest: 'console.log("a");' },
        },
        {
          type: 'request',
          id: 'req_b',
          name: 'B',
          url: 'https://api.test/b',
        },
        {
          type: 'request',
          id: 'req_invalid',
          name: 'Invalid',
          url: 'https://api.test/invalid',
          body: { mode: 'multipart', multipart: { fields: [] } },
        },
      ],
    }),
  });
}

function sendResponse(partial: Partial<ApiSendResponse> = {}): ApiSendResponse {
  return {
    status: 200,
    headers: [{ name: 'content-type', value: 'application/json' }],
    bodyBase64: utf8ToBase64('{"ok":true}'),
    trailers: [],
    durationMs: 12,
    finalUrl: 'https://api.test/b',
    redirectCount: 0,
    protocol: 'http/1.1',
    error: '',
    redirectSetCookies: [],
    ...partial,
  };
}

describe('isolated script runner', () => {
  it('runs in-process fallback for Node tests and preserves visualizer/timeout behavior', async () => {
    const result = await runApiScriptsIsolated(
      scriptInput({
        phase: 'post-response',
        response: sendResponse(),
        scripts: [
          {
            scope: 'request',
            name: 'Run',
            source: `
              rq.visualizer.set('<p>{{name}}</p>', { name: rq.response.json().ok });
              console.log('fallback ok');
            `,
          },
        ],
      }),
      { forceInProcess: true },
    );
    expect(result.error).toBeNull();
    expect(result.logs[0].message).toBe('fallback ok');
    expect(result.visualizer).toMatchObject({
      template: '<p>{{name}}</p>',
      data: { name: true },
    });

    const timedOut = await runApiScriptsIsolated(
      scriptInput({
        timeoutMs: 25,
        scripts: [{ scope: 'request', name: 'Run', source: 'await new Promise(() => {});' }],
      }),
      { forceInProcess: true, timeoutMs: 25 },
    );
    expect(timedOut.error).toMatch(/timed out after 25 ms/i);

    const unavailable = await runApiScriptsIsolated(
      scriptInput({
        scripts: [
          {
            scope: 'request',
            name: 'Run',
            source: `await rq.execution.runRequest('req_other');`,
          },
        ],
      }),
      { forceInProcess: true },
    );
    expect(unavailable.error).toContain('runRequest() is not available here.');

    const controller = new AbortController();
    controller.abort();
    const cancelled = await runApiScriptsIsolated(scriptInput(), {
      forceInProcess: true,
      signal: controller.signal,
    });
    expect(cancelled.error).toBe('Script was cancelled.');
  });

  it('hard-kills a worker that stops responding and keeps streamed logs on timeout', async () => {
    const fake = new FakeWorker();
    const promise = runApiScriptsIsolated(scriptInput({ timeoutMs: 10 }), {
      createWorker: () => fake as unknown as Worker,
      timeoutMs: 10,
      hardTimeoutMs: 25,
    });
    const run = fake.runMessage();
    expect(run['timeoutMs']).toBe(10);
    expect((run['input'] as Record<string, unknown>)['hasRunRequest']).toBe(false);
    expect((run['input'] as Record<string, unknown>)['sendRequest']).toBeUndefined();
    fake.receive({
      type: 'log',
      runId: run['runId'],
      entry: {
        level: 'log',
        phase: 'pre-request',
        scope: 'request',
        scopeName: 'Run',
        message: 'before infinite loop',
      },
    });
    const result = await promise;
    expect(result.error).toBe('Script timed out after 10 ms and was stopped.');
    expect(result.logs.map((entry) => entry.message)).toEqual([
      'before infinite loop',
      'Script timed out after 10 ms and was stopped.',
    ]);
    expect(fake.terminated).toBe(1);
  });

  it('cancels a running worker via AbortSignal and terminates it', async () => {
    const controller = new AbortController();
    const fake = new FakeWorker();
    const promise = runApiScriptsIsolated(scriptInput(), {
      createWorker: () => fake as unknown as Worker,
      signal: controller.signal,
      hardTimeoutMs: 5_000,
    });
    fake.runMessage();
    controller.abort();
    const result = await promise;
    expect(result.error).toBe('Script was cancelled.');
    expect(fake.terminated).toBe(1);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const abortedFake = new FakeWorker();
    const abortedResult = await runApiScriptsIsolated(scriptInput(), {
      createWorker: () => abortedFake as unknown as Worker,
      signal: alreadyAborted.signal,
    });
    expect(abortedResult.error).toBe('Script was cancelled.');
    expect(abortedFake.posted).toEqual([]);
  });

  it('forwards sendRequest/runRequest RPCs to the renderer and resolves the result', async () => {
    const sendRequest = vi.fn(async () => ({
      status: 201,
      headers: [{ name: 'content-type', value: 'text/plain' }],
      bodyBase64: utf8ToBase64('sent'),
      durationMs: 9,
    }));
    const runRequest = vi.fn(async () => ({
      status: 202,
      headers: [],
      bodyBase64: utf8ToBase64('saved'),
      durationMs: 4,
    }));
    const input = scriptInput({ sendRequest, runRequest });
    const fake = new FakeWorker();
    const promise = runApiScriptsIsolated(input, {
      createWorker: () => fake as unknown as Worker,
      hardTimeoutMs: 1_000,
    });
    const run = fake.runMessage();
    expect((run['input'] as Record<string, unknown>)['hasRunRequest']).toBe(true);
    const runId = run['runId'];

    fake.receive({
      type: 'rpc',
      runId,
      id: 1,
      method: 'sendRequest',
      args: [{ url: 'https://api.test/x', method: 'POST', headers: {} }],
    });
    fake.receive({
      type: 'rpc',
      runId,
      id: 2,
      method: 'runRequest',
      args: ['req_saved', { a: 1 }],
    });
    await vi.waitFor(() => expect(sendRequest).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(runRequest).toHaveBeenCalledWith('req_saved', { a: 1 }));

    const forwarded = fake.posted.filter((entry) => entry['type'] === 'rpc-response');
    expect(forwarded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 1,
          ok: true,
          result: expect.objectContaining({ status: 201 }),
        }),
        expect.objectContaining({
          id: 2,
          ok: true,
          result: expect.objectContaining({ status: 202 }),
        }),
      ]),
    );

    const result = doneResult(input);
    fake.receive({ type: 'done', runId, result });
    await expect(promise).resolves.toEqual(result);
    expect(fake.terminated).toBe(1);
  });

  it('reports worker errors and rejects unknown RPC methods cleanly', async () => {
    const fake = new FakeWorker();
    const promise = runApiScriptsIsolated(scriptInput(), {
      createWorker: () => fake as unknown as Worker,
      hardTimeoutMs: 1_000,
    });
    const run = fake.runMessage();
    fake.receive({
      type: 'rpc',
      runId: run['runId'],
      id: 7,
      method: 'deleteEverything',
      args: [],
    });
    await vi.waitFor(() =>
      expect(
        fake.posted.find(
          (entry) => entry['type'] === 'rpc-response' && entry['id'] === 7,
        ),
      ).toMatchObject({ ok: false, error: expect.stringContaining('Unknown script RPC') }),
    );
    fake.receive({
      type: 'fatal',
      runId: run['runId'],
      error: 'worker exploded',
    });
    const result = await promise;
    expect(result.error).toBe('worker exploded');
    expect(fake.terminated).toBe(1);
  });
});

describe('Node worker fallback isolation', () => {
  it('hard-terminates a synchronous infinite loop and streams prior logs', async () => {
    const started = Date.now();
    const result = await runApiScriptsIsolated(
      scriptInput({
        timeoutMs: 100,
        scripts: [
          {
            scope: 'request',
            name: 'Loop',
            source: `console.log('before loop'); while (true) {}`,
          },
        ],
      }),
      { timeoutMs: 100, hardTimeoutMs: 2_000 },
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.error).toBe('Script timed out after 100 ms and was stopped.');
    expect(result.logs.map((entry) => entry.message)).toEqual([
      'before loop',
      'Script timed out after 100 ms and was stopped.',
    ]);
  });

  it('times out and cancels async scripts without hanging', async () => {
    const timedOut = await runApiScriptsIsolated(
      scriptInput({
        timeoutMs: 80,
        scripts: [
          {
            scope: 'request',
            name: 'Hang',
            source: 'await new Promise(() => {});',
          },
        ],
      }),
      { timeoutMs: 80, hardTimeoutMs: 2_000 },
    );
    expect(timedOut.error).toMatch(/timed out after 80 ms/i);

    const controller = new AbortController();
    const started = Date.now();
    const promise = runApiScriptsIsolated(
      scriptInput({
        scripts: [{ scope: 'request', name: 'Loop', source: 'while (true) {}' }],
      }),
      {
        timeoutMs: 5_000,
        hardTimeoutMs: 10_000,
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 100);
    const cancelled = await promise;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(cancelled.error).toBe('Script was cancelled.');

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const immediate = await runApiScriptsIsolated(scriptInput(), {
      signal: alreadyAborted.signal,
      hardTimeoutMs: 5_000,
    });
    expect(immediate.error).toBe('Script was cancelled.');
  });

  it('preserves pm/rq APIs, timers, tests, visualizer and async RPC forwarding', async () => {
    const sendRequest = vi.fn(async (request: { url: string }) => ({
      status: request.url.includes('fetch') ? 203 : 201,
      headers: [{ name: 'content-type', value: 'text/plain' }],
      bodyBase64: utf8ToBase64(request.url.includes('fetch') ? 'fetched' : 'sent'),
      durationMs: 5,
    }));
    const runRequest = vi.fn(async () => ({
      status: 202,
      headers: [{ name: 'content-type', value: 'application/json' }],
      bodyBase64: utf8ToBase64('{"saved":true}'),
      durationMs: 4,
    }));
    const result = await runApiScriptsIsolated(
      scriptInput({
        sendRequest,
        runRequest,
        scripts: [
          {
            scope: 'request',
            name: 'RPC',
            source: `
              const res = await rq.sendRequest({
                url: 'https://api.test/rpc',
                method: 'POST',
                headers: { 'X-Test': '1' },
              });
              console.log('send', res.code, res.text());
              const saved = await rq.execution.runRequest('req_saved', { variables: { a: 1 } });
              console.log('saved', saved.code, saved.json().saved);
              const fetched = await fetch('https://api.test/fetch');
              console.log('fetch', fetched.status, await fetched.text());
              const delayed = await new Promise((resolve) =>
                setTimeout(() => resolve('timer-ok'), 10),
              );
              console.log('timer', delayed);
              rq.visualizer.set('<p>{{name}}</p>', { name: 'Ada' });
              rq.test('math works', () => {
                rq.expect(2).to.equal(2);
              });
            `,
          },
        ],
      }),
      { timeoutMs: 2_000, hardTimeoutMs: 4_000 },
    );
    expect(result.error).toBeNull();
    expect(sendRequest).toHaveBeenCalledTimes(2);
    expect(sendRequest.mock.calls[0][0]).toMatchObject({
      url: 'https://api.test/rpc',
      method: 'POST',
      headers: { 'X-Test': '1' },
    });
    expect(runRequest).toHaveBeenCalledWith('req_saved', { a: 1 });
    expect(result.logs.map((entry) => entry.message)).toEqual([
      'send 201 sent',
      'saved 202 true',
      'fetch 203 fetched',
      'timer timer-ok',
    ]);
    expect(result.tests).toHaveLength(1);
    expect(result.tests[0]).toMatchObject({ name: 'math works', passed: true });
    expect(result.visualizer).toMatchObject({
      template: '<p>{{name}}</p>',
      data: { name: 'Ada' },
    });
  });
});

describe('saved-request runRequest orchestration', () => {
  it('finds the saved request, applies variable overrides, runs post scripts and maps the response', async () => {
    const collection = collectionWithSavedRequests();
    const chain = initialScriptRunRequestChain('req_a');
    const target = collection.items.find(
      (item): item is RequestModel => item.kind === 'request' && item.id === 'req_b',
    )!;
    const build = vi.fn(async () => ({
      skipped: false,
      document: { url: 'https://api.test/b', method: 'GET' },
      collection,
      request: target,
    }));
    const response = sendResponse({ status: 203, durationMs: 0 });
    const send = vi.fn(async () => response);
    const runPost = vi.fn(async () => undefined);
    let clock = 100;
    const result = await executeScriptSavedRequest(
      collection,
      'req_b',
      { a: 1, flag: true, text: 'plain' },
      chain,
      {
        build,
        send,
        runPost,
        now: () => {
          clock += 45;
          return clock;
        },
      },
    );
    expect(build).toHaveBeenCalledWith(
      collection,
      target,
      { depth: 1, requestIds: ['req_a', 'req_b'] },
      { a: '1', flag: 'true', text: 'plain' },
    );
    expect(send).toHaveBeenCalledWith({ url: 'https://api.test/b', method: 'GET' });
    expect(runPost).toHaveBeenCalledWith({
      collection,
      request: target,
      response,
      document: { url: 'https://api.test/b', method: 'GET' },
      runVariables: { a: '1', flag: 'true', text: 'plain' },
      chain: { depth: 1, requestIds: ['req_a', 'req_b'] },
    });
    expect(result).toEqual({
      status: 203,
      headers: response.headers,
      bodyBase64: response.bodyBase64,
      durationMs: 45,
    });
  });

  it('applies the plugins selected on the saved request', async () => {
    const collection = collectionWithSavedRequests();
    const target = collection.items.find(
      (item): item is RequestModel => item.kind === 'request' && item.id === 'req_b',
    )!;
    target.requestPluginIds = ['p'];
    target.responsePluginIds = ['p'];
    const plugin = {
      id: 'p',
      name: 'P',
      enabled: true,
      hooks: ['request', 'response'],
      source:
        'async function hook(input) { return input.request ? { url: input.request.url + "?p=1" } : { status: 207 }; }',
    };
    vi.stubGlobal('window', { htk: { storage: { read: async () => JSON.stringify([plugin]) } } });
    try {
      const send = vi.fn(async () => sendResponse({ status: 200 }));
      const document = { url: 'https://api.test/b', method: 'GET', headers: [], body: { mode: 'none' } };
      const result = await executeScriptSavedRequest(
        collection,
        'req_b',
        undefined,
        initialScriptRunRequestChain('req_a'),
        {
          build: async () => ({ skipped: false, document, collection, request: target }),
          send,
          runPost: async () => undefined,
        },
      );
      expect(send).toHaveBeenCalledWith({ ...document, url: 'https://api.test/b?p=1' });
      expect(result.status).toBe(207);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('merges nested pre/post logs, tests, visualizer and deeper run summaries', async () => {
    const collection = collectionWithSavedRequests();
    const chain = initialScriptRunRequestChain('req_a');
    const target = collection.items.find(
      (item): item is RequestModel => item.kind === 'request' && item.id === 'req_b',
    )!;
    const visualizer = {
      template: '<p>{{ok}}</p>',
      data: { ok: true },
      phase: 'post-response' as const,
      scope: 'request' as const,
      scopeName: 'B',
    };
    const build = vi.fn(async () => ({
      skipped: false,
      document: { url: 'https://api.test/b' },
      collection,
      request: target,
      scriptLogs: [
        {
          level: 'log' as const,
          phase: 'pre-request' as const,
          scope: 'request' as const,
          scopeName: 'B',
          requestId: 'req_b',
          requestName: 'B',
          depth: 1,
          message: 'pre b',
        },
      ],
      scriptTests: [
        {
          assertionId: 'pre-test',
          name: 'pre test',
          passed: true,
          expected: '',
          actual: '',
          description: 'pre test',
          failed: false,
          requestId: 'req_b',
          requestName: 'B',
          depth: 1,
        },
      ],
      scriptVisualizer: null,
      scriptNestedRuns: [
        { requestId: 'req_c', requestName: 'C', depth: 2, visualizer: null },
      ],
    }));
    const runPost = vi.fn(async () => ({
      logs: [
        {
          level: 'warn' as const,
          phase: 'post-response' as const,
          scope: 'request' as const,
          scopeName: 'B',
          requestId: 'req_b',
          requestName: 'B',
          depth: 1,
          message: 'post b',
        },
      ],
      tests: [
        {
          assertionId: 'post-test',
          name: 'post test',
          passed: false,
          expected: '1',
          actual: '2',
          description: 'nope',
          failed: true,
          requestId: 'req_b',
          requestName: 'B',
          depth: 1,
        },
      ],
      visualizer,
      nestedRuns: [
        { requestId: 'req_d', requestName: 'D', depth: 2, visualizer: null },
      ],
    }));
    const result = await executeScriptSavedRequest(collection, 'req_b', undefined, chain, {
      build,
      send: vi.fn(async () => sendResponse()),
      runPost,
    });
    expect(result.nested).toEqual({
      requestId: 'req_b',
      requestName: 'B',
      depth: 1,
      logs: [
        expect.objectContaining({ message: 'pre b', depth: 1, requestId: 'req_b' }),
        expect.objectContaining({ message: 'post b', depth: 1, requestId: 'req_b' }),
      ],
      tests: [
        expect.objectContaining({ name: 'pre test', depth: 1 }),
        expect.objectContaining({ name: 'post test', depth: 1 }),
      ],
      visualizer,
      nestedRuns: [
        { requestId: 'req_c', requestName: 'C', depth: 2, visualizer: null },
        { requestId: 'req_d', requestName: 'D', depth: 2, visualizer: null },
      ],
    });
  });

  it('cancels the nested runRequest chain during build, send and post and skips follow-up work', async () => {
    const collection = collectionWithSavedRequests();
    const chain = initialScriptRunRequestChain('req_a');
    const target = collection.items.find(
      (item): item is RequestModel => item.kind === 'request' && item.id === 'req_b',
    )!;
    const baseBuild = async () => ({
      skipped: false,
      document: { url: 'https://api.test/b' },
      collection,
      request: target,
    });

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const buildBefore = vi.fn(baseBuild);
    await expect(
      executeScriptSavedRequest(collection, 'req_b', undefined, chain, {
        build: buildBefore,
        send: vi.fn(async () => sendResponse()),
        runPost: vi.fn(async () => undefined),
        signal: alreadyAborted.signal,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(buildBefore).not.toHaveBeenCalled();

    const buildController = new AbortController();
    let releaseBuild: ((value: Awaited<ReturnType<typeof baseBuild>>) => void) | null = null;
    const pendingBuild = executeScriptSavedRequest(collection, 'req_b', undefined, chain, {
      build: () =>
        new Promise((resolve) => {
          releaseBuild = resolve;
        }),
      send: vi.fn(async () => sendResponse()),
      runPost: vi.fn(async () => undefined),
      signal: buildController.signal,
    });
    await vi.waitFor(() => expect(releaseBuild).not.toBeNull());
    buildController.abort();
    releaseBuild!(await baseBuild());
    await expect(pendingBuild).rejects.toThrow(/cancelled/i);

    const sendController = new AbortController();
    const postAfterCancel = vi.fn(async () => undefined);
    let releaseSend: ((response: ApiSendResponse) => void) | null = null;
    const pendingSend = executeScriptSavedRequest(collection, 'req_b', undefined, chain, {
      build: vi.fn(baseBuild),
      send: () =>
        new Promise<ApiSendResponse>((resolve) => {
          releaseSend = resolve;
        }),
      runPost: postAfterCancel,
      signal: sendController.signal,
    });
    await vi.waitFor(() => expect(releaseSend).not.toBeNull());
    sendController.abort();
    releaseSend!(sendResponse());
    await expect(pendingSend).rejects.toThrow(/cancelled/i);
    expect(postAfterCancel).not.toHaveBeenCalled();

    const postController = new AbortController();
    let releasePost: ((value: unknown) => void) | null = null;
    const pendingPost = executeScriptSavedRequest(collection, 'req_b', undefined, chain, {
      build: vi.fn(baseBuild),
      send: vi.fn(async () => sendResponse()),
      runPost: () =>
        new Promise((resolve) => {
          releasePost = resolve;
        }),
      signal: postController.signal,
    });
    await vi.waitFor(() => expect(releasePost).not.toBeNull());
    postController.abort();
    releasePost!({ logs: [], tests: [], visualizer: null });
    await expect(pendingPost).rejects.toThrow(/cancelled/i);
  });

  it('guardrails missing, recursive, deep, invalid, skipped and failed saved requests', async () => {
    const collection = collectionWithSavedRequests();
    const chain = initialScriptRunRequestChain('req_a');
    const target = collection.items.find(
      (item): item is RequestModel => item.kind === 'request' && item.id === 'req_b',
    )!;
    const deps = {
      build: vi.fn(async () => ({
        skipped: false,
        document: { url: 'https://api.test/b' },
        collection,
        request: target,
      })),
      send: vi.fn(async () => sendResponse()),
      runPost: vi.fn(async () => undefined),
    };
    await expect(
      executeScriptSavedRequest(collection, 'missing', undefined, chain, deps),
    ).rejects.toThrow(/not found/i);
    await expect(
      executeScriptSavedRequest(collection, 'req_a', undefined, chain, deps),
    ).rejects.toThrow(/recursively/i);
    await expect(
      executeScriptSavedRequest(collection, 'req_b', undefined, chain, deps),
    ).resolves.toMatchObject({ status: 200 });
    deps.build.mockClear();
    await expect(
      executeScriptSavedRequest(collection, 'req_b', undefined, { depth: 3, requestIds: ['req_x'] }, deps),
    ).rejects.toThrow(/at most 3/i);
    expect(deps.build).not.toHaveBeenCalled();
    await expect(
      executeScriptSavedRequest(collection, 'req_invalid', undefined, chain, deps),
    ).rejects.toThrow(/Multipart body has no enabled fields/i);

    const skipped = {
      ...deps,
      build: vi.fn(async () => ({
        skipped: true,
        document: {},
        collection,
        request: target,
      })),
    };
    await expect(
      executeScriptSavedRequest(collection, 'req_b', undefined, chain, skipped),
    ).rejects.toThrow(/skipped/i);

    const failed = {
      ...deps,
      build: vi.fn(async () => ({
        skipped: false,
        document: { url: 'https://api.test/b' },
        collection,
        request: target,
      })),
      send: vi.fn(async () => sendResponse({ error: 'network down' })),
    };
    await expect(
      executeScriptSavedRequest(collection, 'req_b', undefined, chain, failed),
    ).rejects.toThrow('network down');
  });
});
