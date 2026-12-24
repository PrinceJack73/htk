import { useCallback, useEffect, useState } from 'react';
import type { DaemonState } from '@shared/contract';

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function useDaemon() {
  const [state, setState] = useState<DaemonState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const off = window.htk.daemon.onState((next) => {
      if (cancelled) return;
      setState(next);
      setError(null);
    });
    void window.htk.daemon
      .ensureRunning()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch((err) => {
        if (!cancelled) setError(describe(err));
      });
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  const retry = useCallback(async () => {
    setError(null);
    try {
      setState(await window.htk.daemon.ensureRunning());
    } catch (err) {
      setError(describe(err));
    }
  }, []);

  const restart = useCallback(async () => {
    setError(null);
    try {
      setState(await window.htk.daemon.restart());
    } catch (err) {
      setError(describe(err));
    }
  }, []);

  return { state, error, retry, restart };
}
