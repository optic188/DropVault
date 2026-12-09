import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { ApiError } from '@/api/client';
import { getReservation } from '@/api/reservations';
import type { Reservation, ReservationClock } from '@/api/reservations';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { TextLink } from '@/components/ui/TextLink';
import { TimeText } from '@/components/ui/TimeText';
import { AreaPage } from '@/pages/AreaPage';
import { useSession } from '@/session/context';
import { CheckoutPayment } from './CheckoutPayment';

interface CheckoutPageProps {
  reservationId?: string;
}

export const CheckoutRoute = () => {
  const { pathname } = useLocation();
  let reservationId: string | undefined;
  try {
    reservationId = decodeURIComponent(pathname.split('/').filter(Boolean).at(-1) ?? '');
  } catch {
    reservationId = undefined;
  }
  return <CheckoutPage key={reservationId} reservationId={reservationId} />;
};

const CheckoutPage = ({ reservationId }: CheckoutPageProps) => {
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [reservation, setReservation] = useState<Reservation>();
  const [error, setError] = useState<'not-found' | 'failed' | undefined>(reservationId ? undefined : 'not-found');
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(0);
  const clock = useRef<ReservationClock>(null);
  const activeRead = useRef<AbortController>(null);
  const queuedRead = useRef(false);

  const requestRead = useCallback(() => {
    if (activeRead.current || queuedRead.current) return;
    queuedRead.current = true;
    setAttempt(value => value + 1);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (clock.current) setNow(estimateServerTime(clock.current));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!reservationId || !session) return;
    const controller = new AbortController();
    const { signal } = controller;
    queuedRead.current = false;
    activeRead.current = controller;

    async function read() {
      try {
        const result = await getReservation(reservationId!, signal).catch(async (failure: unknown) => {
          if (signal.aborted || !(failure instanceof ApiError && failure.code === 'FORBIDDEN')) throw failure;
          const currentSession = await getSession(signal);
          if (signal.aborted) return;
          if (currentSession.role === session?.role) throw failure;
          restoreSession(session);
        });
        if (result && !signal.aborted) {
          const next = result.reservation;
          clock.current = next.status === 'active' ? result.clock : null;
          setNow(estimateServerTime(result.clock));
          setReservation(next);
          setError(undefined);
        }
      } catch (failure) {
        if (signal.aborted) return;
        if (isUnauthenticated(failure)) clearSession(session);
        else if (failure instanceof ApiError && failure.code === 'NOT_FOUND') {
          clock.current = null;
          setReservation(undefined);
          setError('not-found');
        } else setError('failed');
      } finally {
        if (activeRead.current === controller) activeRead.current = null;
      }
    }

    void read();
    return () => {
      controller.abort();
      if (activeRead.current === controller) activeRead.current = null;
    };
  }, [attempt, clearSession, reservationId, restoreSession, session]);

  const active = reservation?.status === 'active';
  const deadlineReached = active && now >= Date.parse(reservation.expiresAt);
  useEffect(() => {
    if (!active) return;
    const first = deadlineReached ? window.setTimeout(requestRead, 0) : undefined;
    const interval = window.setInterval(requestRead, 5_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(interval);
    };
  }, [active, deadlineReached, requestRead]);

  const remaining = reservation ? Math.max(0, Math.ceil((Date.parse(reservation.expiresAt) - now) / 1_000)) : 0;

  return (
    <AreaPage title="Checkout">
      <div className="mt-6 space-y-4">
        <TextLink to="/">Back to catalog</TextLink>
        {!reservation && !error && <p role="status">Loading reservation…</p>}
        {error === 'not-found' && <p role="alert" className="text-error">Reservation not found.</p>}
        {error === 'failed' && (
          <div className="space-y-2">
            <p role="alert" className="text-error">Could not load the reservation.</p>
            <Button onClick={requestRead}>Try again</Button>
          </div>
        )}
        {reservation && (
          <>
            <section aria-label="Reservation" className="space-y-4 rounded-md border border-border bg-surface p-4">
              <p>Status: <strong>{reservation.status}</strong></p>
              <p>Expires at: <TimeText timestamp={reservation.expiresAt} /></p>
              {reservation.status === 'active' && <p>Time remaining: {formatTime(remaining)}</p>}
              <ul aria-label="Reserved items" className="space-y-3">
                {reservation.items.map(item => (
                  <li key={item.stockId} className="rounded-md border border-border p-3">
                    <p className="break-all font-medium">{item.stockId}</p>
                    <p>{item.stockType === 'pooled' ? `Quantity: ${item.quantity}` : `Serials: ${item.serials.join(', ')}`}</p>
                    <p>Unit price (minor units): {item.unitPriceMinor}</p>
                  </li>
                ))}
              </ul>
              <p className="font-semibold">Total (minor units): {reservation.totalMinor}</p>
            </section>
            <CheckoutPayment key={session?.userId} reservationId={reservation.reservationId}
              reservationStatus={reservation.status} onReservationChange={requestRead} />
          </>
        )}
      </div>
    </AreaPage>
  );
};

function estimateServerTime(clock: ReservationClock): number {
  return clock.serverTimeMs + Math.max(0, performance.now() - clock.observedAtMs);
}

function formatTime(seconds: number): string {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
