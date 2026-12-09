import { useEffect, useState } from 'react';
import { ApiError } from '@/api/client';
import { listPurchases } from '@/api/purchases';
import type { Purchase } from '@/api/purchases';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { TextLink } from '@/components/ui/TextLink';
import { AreaPage } from '@/pages/AreaPage';
import { useSession } from '@/session/context';
import { GiftInbox } from './GiftInbox';
import { PurchaseCard } from './PurchaseCard';

type PurchaseState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; purchases: Purchase[] };

export const PurchasesPage = () => {
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [state, setState] = useState<PurchaseState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      try {
        const purchases = await listPurchases(signal);
        const current = await getSession(signal);
        if (signal.aborted) return;
        if (current.userId !== session!.userId || current.role !== session!.role) {
          restoreSession(session);
          return;
        }
        setState({ status: 'ready', purchases });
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
    <AreaPage title="My purchases">
      <div className="mt-6 space-y-4">
        <TextLink to="/">Back to catalog</TextLink>
        {state.status === 'loading' && <p role="status">Loading purchases…</p>}
        {state.status === 'failed' && (
          <div className="space-y-2">
            <p role="alert" className="text-error">Could not load purchases.</p>
            <Button onClick={() => { setState({ status: 'loading' }); setAttempt(value => value + 1); }}>Try again</Button>
          </div>
        )}
        {state.status === 'ready' && (state.purchases.length
          ? <div className="space-y-4">{state.purchases.map(purchase => <PurchaseCard key={purchase.orderId} purchase={purchase} />)}</div>
          : <p>No purchases yet.</p>)}
        <GiftInbox />
      </div>
    </AreaPage>
  );
};
