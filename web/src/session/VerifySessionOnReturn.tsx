import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { useSession } from './context';

interface VerifySessionOnReturnProps {
  children: ReactNode;
}

export const VerifySessionOnReturn = ({ children }: VerifySessionOnReturnProps) => {
  const { state, clearSession, restoreSession } = useSession();
  const session = state.status === 'signedIn' ? state.session : undefined;
  const [status, setStatus] = useState<'ready' | 'checking' | 'failed'>('ready');
  const active = useRef<AbortController | null>(null);
  const latest = useRef(0);

  const check = useCallback(() => {
    if (!session) return;
    const controller = new AbortController();
    const version = ++latest.current;
    active.current?.abort();
    active.current = controller;
    setStatus('checking');
    void getSession(controller.signal).then(current => {
      if (controller.signal.aborted || version !== latest.current) return;
      if (current.userId !== session.userId || current.role !== session.role) restoreSession(session);
      else setStatus('ready');
    }).catch((failure: unknown) => {
      if (controller.signal.aborted || version !== latest.current) return;
      if (isUnauthenticated(failure)) clearSession(session);
      else setStatus('failed');
    }).finally(() => {
      if (active.current === controller) active.current = null;
    });
  }, [clearSession, restoreSession, session]);

  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', onVisible);
      latest.current += 1;
      active.current?.abort();
      active.current = null;
    };
  }, [check]);

  return (
    <>
      {status === 'checking' && <p role="status" className="mx-auto max-w-md px-4 py-12">Checking your session…</p>}
      {status === 'failed' && (
        <div className="mx-auto max-w-md px-4 py-12">
          <p role="alert">Could not check your session.</p>
          <Button className="mt-4" onClick={check}>Try again</Button>
        </div>
      )}
      <div hidden={status !== 'ready'}>{children}</div>
    </>
  );
};
