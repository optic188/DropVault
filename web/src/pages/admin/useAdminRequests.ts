import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '@/api/client';
import { isUnauthenticated } from '@/api/session';
import { useSession } from '@/session/context';

interface ReadState<T> {
  data?: T;
  error?: string;
}

const refreshIntervalMs = 5_000;

export function useAdminPolling<T>(read: (signal: AbortSignal) => Promise<T>, fallback: string, dataVersion = 0) {
  const { clearSession, restoreSession, state: sessionState } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [state, setState] = useState<ReadState<T>>({});
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    if (!session) return;
    let activeRead: AbortController | undefined;

    async function refreshData() {
      if (activeRead) return;
      const controller = new AbortController();
      activeRead = controller;

      try {
        const data = await read(controller.signal);
        if (!controller.signal.aborted) setState({ data });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isUnauthenticated(error)) clearSession(session);
        else if (isForbidden(error)) restoreSession(session);
        else setState(previous => ({ ...previous, error: errorMessage(error, fallback) }));
      } finally {
        activeRead = undefined;
      }
    }

    void refreshData();
    const timer = window.setInterval(() => void refreshData(), refreshIntervalMs);
    return () => {
      window.clearInterval(timer);
      activeRead?.abort();
    };
  }, [clearSession, dataVersion, fallback, read, restoreSession, revision, session]);

  return { ...state, refresh };
}

export function useAdminSubmission() {
  const { clearSession, restoreSession, state } = useSession();
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(operation: () => Promise<void>, fallback: string) {
    if (inFlight.current || state.status !== 'signedIn') return;
    const { session } = state;
    inFlight.current = true;
    setSaving(true);
    setError(undefined);

    try {
      await operation();
    } catch (error) {
      if (isUnauthenticated(error)) clearSession(session);
      else if (isForbidden(error)) restoreSession(session);
      else setError(errorMessage(error, fallback));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return { error, saving, setError, submit };
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof ApiError ? error.message : fallback;
}

function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'FORBIDDEN';
}
