import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { ApiError } from '@/api/client';
import { claimGift } from '@/api/purchases';
import type { Purchase } from '@/api/purchases';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { TextLink } from '@/components/ui/TextLink';
import { AreaPage } from '@/pages/AreaPage';
import { useSession } from '@/session/context';
import { PurchaseCard } from './PurchaseCard';

export const GiftClaimPage = () => {
  const { hash } = useLocation();
  const token = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('token') ?? '';
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [purchase, setPurchase] = useState<Purchase>();
  const [error, setError] = useState<'unavailable' | 'failed'>();
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController>(null);

  useEffect(() => () => { active.current?.abort(); }, []);

  async function submit() {
    if (!session || active.current || !token) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const before = await getSession(controller.signal);
      if (controller.signal.aborted) return;
      if (before.userId !== session.userId || before.role !== session.role) {
        restoreSession(session);
        return;
      }
      const result = await claimGift(token, controller.signal);
      const current = await getSession(controller.signal);
      if (controller.signal.aborted) return;
      if (current.userId !== session.userId || current.role !== session.role) restoreSession(session);
      else setPurchase(result);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (isUnauthenticated(failure)) clearSession(session);
      else if (failure instanceof ApiError && failure.code === 'GIFT_CLAIM_UNAVAILABLE') setError('unavailable');
      else if (failure instanceof ApiError && failure.code === 'FORBIDDEN') {
        try {
          const current = await getSession(controller.signal);
          if (controller.signal.aborted) return;
          if (current.userId !== session.userId || current.role !== session.role) restoreSession(session);
          else setError('failed');
        } catch (checkFailure) {
          if (!controller.signal.aborted && isUnauthenticated(checkFailure)) clearSession(session);
          else if (!controller.signal.aborted) setError('failed');
        }
      } else setError('failed');
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <AreaPage title="Claim gift">
      <div className="mt-6 space-y-4">
        <TextLink to="/purchases">Back to purchases</TextLink>
        {purchase ? <PurchaseCard purchase={purchase} /> : (
          <>
            {(error === 'unavailable' || !token) && <p role="alert" className="text-error">This gift link is unavailable.</p>}
            {error === 'failed' && <p role="alert" className="text-error">Could not claim the gift. Try again.</p>}
            {token && <Button disabled={busy} onClick={submit}>{busy ? 'Claiming…' : 'Claim gift'}</Button>}
          </>
        )}
      </div>
    </AreaPage>
  );
};
