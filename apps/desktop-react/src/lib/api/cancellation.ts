/**
 * Small cancellation helpers shared by the API send pipeline, script runner
 * and nested saved-request execution. Keeping them dependency-free lets the
 * renderer, script workers and unit tests agree on one cancellation contract.
 */

export const REQUEST_CANCELLED_MESSAGE = 'Request was cancelled.';
export const SCRIPT_CANCELLED_MESSAGE = 'Script was cancelled.';

export class RequestCancelledError extends Error {
  constructor(message: string = REQUEST_CANCELLED_MESSAGE) {
    super(message);
    this.name = 'RequestCancelledError';
  }
}

export function isCancellationError(error: unknown): boolean {
  if (error instanceof RequestCancelledError) return true;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === 'AbortError' || candidate.name === 'RequestCancelledError') return true;
  if (typeof candidate.message !== 'string') return false;
  return (
    candidate.message === REQUEST_CANCELLED_MESSAGE ||
    candidate.message === SCRIPT_CANCELLED_MESSAGE ||
    /^Request (?:was )?cancell?ed\.?$/i.test(candidate.message) ||
    /^Script (?:was )?cancell?ed\.?$/i.test(candidate.message)
  );
}

export function throwIfAborted(
  signal: AbortSignal | undefined,
  message: string = REQUEST_CANCELLED_MESSAGE,
): void {
  if (signal?.aborted) throw new RequestCancelledError(message);
}

/**
 * Await `promise`, rejecting promptly with a cancellation error if `signal`
 * aborts first. `onAbort` runs once when cancellation fires so callers can
 * notify a host process / IPC handler to drop the underlying operation.
 */
export function awaitAbortable<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbort?: () => void,
  message: string = REQUEST_CANCELLED_MESSAGE,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    try {
      onAbort?.();
    } catch {
      // Cancellation cleanup is best effort.
    }
    return Promise.reject(new RequestCancelledError(message));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', handleAbort);
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        onAbort?.();
      } catch {
        // Cancellation cleanup is best effort.
      }
      reject(new RequestCancelledError(message));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/** Track one active abortable operation and reset cleanly when it settles. */
export class CancellationController {
  private active: AbortController | null = null;

  get signal(): AbortSignal | undefined {
    return this.active?.signal;
  }

  get activeSignal(): AbortSignal | null {
    return this.active && !this.active.signal.aborted ? this.active.signal : null;
  }

  begin(): AbortController {
    if (this.active && !this.active.signal.aborted) this.active.abort();
    const next = new AbortController();
    this.active = next;
    return next;
  }

  cancel(): boolean {
    if (!this.active || this.active.signal.aborted) return false;
    this.active.abort();
    return true;
  }

  end(controller: AbortController): void {
    if (this.active === controller) this.active = null;
  }

  abort(): void {
    if (this.active && !this.active.signal.aborted) this.active.abort();
    this.active = null;
  }
}

let requestSequence = 0;

export function newCancellationId(prefix = 'req'): string {
  requestSequence += 1;
  return `${prefix}_${Date.now().toString(36)}_${requestSequence.toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}
