import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createSession, deleteSession, getSession, isUnauthenticated } from '@/api/session';
import type { Credentials, Session } from '@/api/session';
import { SessionContext } from './context';
import type { SessionState } from './context';

interface SessionProviderProps {
  children: ReactNode;
}

export const SessionProvider = ({ children }: SessionProviderProps) => {
  const [state, setState] = useState<SessionState>({ status: 'loading' });
  const { status } = state;

  useEffect(() => {
    if (status !== 'loading') return;
    const controller = new AbortController();

    async function restore() {
      try {
        const session = await getSession(controller.signal);
        if (!controller.signal.aborted) setState({ status: 'signedIn', session });
      } catch (error) {
        if (controller.signal.aborted) return;
        setState({ status: isUnauthenticated(error) ? 'signedOut' : 'unavailable' });
      }
    }

    void restore();
    return () => controller.abort();
  }, [status]);

  const restoreSession = useCallback((expectedSession?: Session) => {
    setState(current => {
      if (expectedSession && (current.status !== 'signedIn' || current.session !== expectedSession)) return current;
      return { status: 'loading' };
    });
  }, []);

  const signIn = async (credentials: Credentials) => {
    const session = await createSession(credentials);
    setState({ status: 'signedIn', session });
  };

  const clearSession = useCallback((expectedSession?: Session) => {
    setState(current => {
      if (expectedSession && (current.status !== 'signedIn' || current.session !== expectedSession)) return current;
      return { status: 'signedOut' };
    });
  }, []);

  const signOut = async () => {
    try {
      await deleteSession();
    } catch (error) {
      if (!isUnauthenticated(error)) throw error;
    }
    clearSession();
  };

  return (
    <SessionContext.Provider value={{ state, restoreSession, signIn, signOut, clearSession }}>
      {children}
    </SessionContext.Provider>
  );
};
