import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '@/api/client';
import { createCheckout, getCheckout } from '@/api/checkouts';
import type { Checkout } from '@/api/checkouts';
import type { Reservation } from '@/api/reservations';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { useSession } from '@/session/context';

interface CheckoutPaymentProps {
  reservationId: string;
  reservationStatus: Reservation['status'];
  onReservationChange: () => void;
}

interface SavedCheckout {
  key: string;
  checkoutId?: string;
  openWhenReady: boolean;
}

export const CheckoutPayment = ({ reservationId, reservationStatus, onReservationChange }: CheckoutPaymentProps) => {
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [initialized, setInitialized] = useState(false);
  const [creating, setCreating] = useState(false);
  const [hasSaved, setHasSaved] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);
  const [checkoutId, setCheckoutId] = useState<string>();
  const [checkout, setCheckout] = useState<Checkout>();
  const [error, setError] = useState<string>();
  const [readAttempt, setReadAttempt] = useState(0);
  const creation = useRef<AbortController>(null);

  const handleFailure = useCallback(async (failure: unknown, signal: AbortSignal) => {
    if (signal.aborted || !session) return;
    if (failure instanceof CheckoutStorageError) {
      setStorageFailed(true);
      setError('Could not save payment in this tab.');
      return;
    }
    if (isUnauthenticated(failure)) {
      clearSession(session);
      return;
    }
    if (failure instanceof ApiError && failure.code === 'FORBIDDEN') {
      try {
        const current = await getSession(signal);
        if (signal.aborted) return;
        if (current.role !== session.role || current.userId !== session.userId) {
          restoreSession(session);
          return;
        }
      } catch (sessionFailure) {
        if (signal.aborted) return;
        if (isUnauthenticated(sessionFailure)) {
          clearSession(session);
          return;
        }
      }
    }
    if (!signal.aborted) setError(paymentError(failure));
  }, [clearSession, restoreSession, session]);

  const startCreation = useCallback(async (saved: SavedCheckout) => {
    if (creation.current || !session) return;
    const controller = new AbortController();
    creation.current = controller;
    setCreating(true);
    setError(undefined);
    try {
      const id = await createCheckout(reservationId, saved.key, controller.signal);
      if (controller.signal.aborted) return;
      writeSaved(reservationId, { ...saved, checkoutId: id });
      setCheckoutId(id);
    } catch (failure) {
      await handleFailure(failure, controller.signal);
    } finally {
      if (creation.current === controller) creation.current = null;
      if (!controller.signal.aborted) setCreating(false);
    }
  }, [handleFailure, reservationId, session]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    async function initialize() {
      try {
        const saved = readSaved(reservationId);
        if (!active) return;
        setHasSaved(Boolean(saved));
        if (saved?.checkoutId) setCheckoutId(saved.checkoutId);
        else if (saved) void startCreation(saved);
        setInitialized(true);
      } catch {
        if (active) {
          setStorageFailed(true);
          setError('Could not restore payment in this tab.');
          setInitialized(true);
        }
      }
    }
    const timer = window.setTimeout(() => { void initialize(); }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
      creation.current?.abort();
      creation.current = null;
    };
  }, [reservationId, session, startCreation]);

  useEffect(() => {
    if (!checkoutId || !session) return;
    const controller = new AbortController();
    let timer: number | undefined;

    async function read() {
      try {
        const current = await getCheckout(checkoutId!, reservationId, controller.signal);
        if (controller.signal.aborted) return;
        setCheckout(current);
        setError(undefined);
        if (current.status === 'confirmed' || current.status === 'expired') onReservationChange();
        const saved = readSaved(reservationId);
        if (saved && saved.checkoutId === checkoutId && saved.openWhenReady) {
          if ((current.status === 'in_progress' || (current.status === 'failed' && reservationStatus === 'active')) && current.checkoutUrl) {
            writeSaved(reservationId, { ...saved, openWhenReady: false });
            window.location.assign(current.checkoutUrl);
            return;
          }
          if (current.status !== 'in_progress') writeSaved(reservationId, { ...saved, openWhenReady: false });
        }
        if (current.status !== 'confirmed') timer = window.setTimeout(read, 3_000);
      } catch (failure) {
        await handleFailure(failure, controller.signal);
        if (!controller.signal.aborted) timer = window.setTimeout(read, 3_000);
      }
    }

    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [checkoutId, handleFailure, onReservationChange, readAttempt, reservationId, reservationStatus, session]);

  function continueToPayment() {
    try {
      const existing = readSaved(reservationId);
      const saved: SavedCheckout = existing
        ? { ...existing, openWhenReady: true }
        : { key: crypto.randomUUID(), openWhenReady: true };
      writeSaved(reservationId, saved);
      setHasSaved(true);
      setError(undefined);
      if (saved.checkoutId) setReadAttempt(value => value + 1);
      else void startCreation(saved);
    } catch {
      setStorageFailed(true);
      setError('Could not save payment in this tab.');
    }
  }

  function retryCreation() {
    try {
      const saved = readSaved(reservationId);
      if (!saved) throw new CheckoutStorageError();
      void startCreation(saved);
    } catch {
      setStorageFailed(true);
      setError('Could not restore payment in this tab.');
    }
  }

  return (
    <section aria-label="Payment" className="space-y-3 rounded-md border border-border bg-surface p-4">
      <h2 className="text-lg font-semibold">Payment</h2>
      {(!initialized || creating || (checkoutId && !checkout && !error)) && <p role="status">Loading payment…</p>}
      {checkout && (
        <>
          <p>Payment status: <strong>{checkout.status}</strong></p>
          {checkout.orderId && <p>Order ID: {checkout.orderId}</p>}
          {checkout.refundStatus && <p>Refund status: <strong>{checkout.refundStatus}</strong></p>}
          {checkout.status === 'in_progress' && !checkout.checkoutUrl && <p role="status">Waiting for the payment page…</p>}
        </>
      )}
      {error && <p role="alert" className="text-error">{error}</p>}
      {initialized && !creating && !storageFailed && ((!checkoutId && !error && reservationStatus === 'active')
        || (checkout?.checkoutUrl && (checkout.status === 'in_progress'
          || (checkout.status === 'failed' && reservationStatus === 'active')))) && (
        <Button onClick={continueToPayment}>Continue to payment</Button>
      )}
      {!storageFailed && error && (checkoutId
        ? <Button variant="secondary" onClick={() => setReadAttempt(value => value + 1)}>Try again</Button>
        : hasSaved && !creating && <Button variant="secondary" onClick={retryCreation}>Try again</Button>)}
    </section>
  );
};

function storageKey(reservationId: string): string {
  return `dropvault.checkout.${reservationId}`;
}

class CheckoutStorageError extends Error {}

function readSaved(reservationId: string): SavedCheckout | undefined {
  try {
    const value = sessionStorage.getItem(storageKey(reservationId));
    if (!value) return;
    const saved: unknown = JSON.parse(value);
    if (!saved || typeof saved !== 'object' || !('key' in saved) || typeof saved.key !== 'string' || !saved.key
      || !('openWhenReady' in saved) || typeof saved.openWhenReady !== 'boolean'
      || ('checkoutId' in saved && (typeof saved.checkoutId !== 'string' || !saved.checkoutId))) {
      throw new CheckoutStorageError();
    }
    return saved as SavedCheckout;
  } catch {
    throw new CheckoutStorageError();
  }
}

function writeSaved(reservationId: string, saved: SavedCheckout) {
  try {
    sessionStorage.setItem(storageKey(reservationId), JSON.stringify(saved));
  } catch {
    throw new CheckoutStorageError();
  }
}

function paymentError(failure: unknown): string {
  if (failure instanceof ApiError) {
    if (failure.code === 'NOT_FOUND') return 'Checkout not found.';
    if (failure.code === 'RESERVATION_EXPIRED') return 'The reservation has expired.';
    if (failure.code === 'IDEMPOTENCY_KEY_CONFLICT') return 'The payment key belongs to another reservation.';
    return `Could not complete payment (${failure.code}): ${failure.message}`;
  }
  return 'Could not load payment. Try again.';
}
