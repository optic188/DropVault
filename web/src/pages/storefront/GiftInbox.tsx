import { useEffect, useState } from 'react';
import { ApiError } from '@/api/client';
import { listGiftInbox } from '@/api/purchases';
import type { GiftDelivery } from '@/api/purchases';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { TextLink } from '@/components/ui/TextLink';
import { TimeText } from '@/components/ui/TimeText';
import { useSession } from '@/session/context';

type InboxState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; gifts: GiftDelivery[] };

export const GiftInbox = () => {
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [state, setState] = useState<InboxState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      try {
        const gifts = await listGiftInbox(signal);
        const current = await getSession(signal);
        if (signal.aborted) return;
        if (current.userId !== session!.userId || current.role !== session!.role) restoreSession(session);
        else setState({ status: 'ready', gifts });
      } catch (failure) {
        if (signal.aborted) return;
        if (isUnauthenticated(failure)) clearSession(session);
        else if (failure instanceof ApiError && failure.code === 'FORBIDDEN') {
          try {
            const current = await getSession(signal);
            if (signal.aborted) return;
            if (current.userId !== session!.userId || current.role !== session!.role) restoreSession(session);
            else setState({ status: 'failed' });
          } catch (checkFailure) {
            if (!signal.aborted && isUnauthenticated(checkFailure)) clearSession(session);
            else if (!signal.aborted) setState({ status: 'failed' });
          }
        } else setState({ status: 'failed' });
      }
    }
    void read();
    return () => controller.abort();
  }, [attempt, clearSession, restoreSession, session]);

  return (
    <section aria-labelledby="gift-inbox-title" className="space-y-3 rounded-md border border-border bg-surface p-4">
      <h2 id="gift-inbox-title" className="text-lg font-semibold">Gift inbox</h2>
      {state.status === 'loading' && <p role="status">Loading gifts…</p>}
      {state.status === 'failed' && (
        <div className="space-y-2">
          <p role="alert" className="text-error">Could not load gift links.</p>
          <Button onClick={() => { setState({ status: 'loading' }); setAttempt(value => value + 1); }}>Try again</Button>
        </div>
      )}
      {state.status === 'ready' && (state.gifts.length ? (
        <ul className="space-y-3">{state.gifts.map(gift => (
          <li key={gift.orderId} className="space-y-1">
            <TextLink to={gift.claimPath}>Claim gift for order {gift.orderId}</TextLink>
            <p>Expires at: <TimeText timestamp={gift.expiresAt} /></p>
          </li>
        ))}</ul>
      ) : <p>No gift links yet.</p>)}
    </section>
  );
};
