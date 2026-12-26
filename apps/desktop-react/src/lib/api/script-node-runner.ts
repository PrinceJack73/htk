/**
 * Node worker_threads transport for runApiScriptsIsolated.
 *
 * Loaded only when no browser Worker is available (vitest/Node). The worker
 * script is a plain .mjs file so it can register TypeScript module hooks
 * before importing the shared script runtime.
 */
import type { ScriptWorkerTransport } from './script-runner';

type NodeWorkerModule = typeof import('node:worker_threads');

function loadWorkerThreads(): Promise<NodeWorkerModule> {
  return import('node:worker_threads');
}

export async function createNodeScriptWorkerTransport(): Promise<ScriptWorkerTransport> {
  const { Worker: NodeWorker } = await loadWorkerThreads();
  const workerUrl = new URL('./script-node-worker.mjs', import.meta.url);
  const worker = new NodeWorker(workerUrl);

  let messageHandler: ((data: unknown) => void) | null = null;
  let errorHandler: ((message: string) => void) | null = null;
  let closed = false;
  const earlyMessages: unknown[] = [];

  worker.on('message', (data: unknown) => {
    if (messageHandler) messageHandler(data);
    else earlyMessages.push(data);
  });
  worker.on('error', (error: Error) => {
    if (closed) return;
    errorHandler?.(error instanceof Error ? error.message : String(error));
  });
  worker.on('exit', (code: number) => {
    if (closed || code === 0) return;
    errorHandler?.(`Script worker exited with code ${code}.`);
  });

  return {
    postMessage(message: unknown) {
      if (closed) return;
      worker.postMessage(message);
    },
    terminate() {
      if (closed) return;
      closed = true;
      messageHandler = null;
      errorHandler = null;
      try {
        void worker.terminate().catch(() => undefined);
      } catch {
        // Ignore terminate failures.
      }
    },
    onMessage(handler) {
      messageHandler = handler;
      for (const message of earlyMessages.splice(0)) handler(message);
    },
    onError(handler) {
      errorHandler = handler;
    },
  };
}
