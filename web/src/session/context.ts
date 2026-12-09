import { createContext, useContext } from 'react';
import type { Credentials, Session } from '@/api/session';

export type SessionState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'signedOut' }
  | { status: 'signedIn'; session: Session };

interface SessionContextValue {
  state: SessionState;
  restoreSession: (expectedSession?: Session) => void;
  signIn: (credentials: Credentials) => Promise<void>;
  signOut: () => Promise<void>;
  clearSession: (expectedSession?: Session) => void;
}

export const SessionContext = createContext<SessionContextValue | null>(null);

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext);
  if (!context) throw new Error('Missing SessionProvider.');
  return context;
}
