import { useEffect, useState } from 'react';
import { ApiError } from '@/api/client';
import { listAdminOrders } from '@/api/adminOrders';
import type { AdminOrder } from '@/api/adminOrders';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { TimeText } from '@/components/ui/TimeText';
import { useSession } from '@/session/context';
import { AdminReadError } from './AdminReadError';

type OrderState = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; orders: AdminOrder[] };

export const AdminOrders = () => {
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [state, setState] = useState<OrderState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    async function read() {
      try {
        const orders = await listAdminOrders(controller.signal);
        const current = await getSession(controller.signal);
        if (controller.signal.aborted) return;
        if (current.userId !== session!.userId || current.role !== session!.role) restoreSession(session);
        else setState({ status: 'ready', orders });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isUnauthenticated(error)) clearSession(session);
        else if (error instanceof ApiError && error.code === 'FORBIDDEN') {
          try {
            const current = await getSession(controller.signal);
            if (controller.signal.aborted) return;
            if (current.userId !== session!.userId || current.role !== session!.role) restoreSession(session);
            else setState({ status: 'failed', message: error.message });
          } catch (checkFailure) {
            if (controller.signal.aborted) return;
            if (isUnauthenticated(checkFailure)) clearSession(session);
            else setState({ status: 'failed', message: 'Could not check your session.' });
          }
        } else setState({ status: 'failed', message: error instanceof ApiError ? error.message : 'Could not load orders.' });
      }
    }
    void read();
    return () => controller.abort();
  }, [attempt, clearSession, restoreSession, session]);

  function refresh() {
    setState({ status: 'loading' });
    setAttempt(value => value + 1);
  }

  return (
    <section aria-label="Orders" className="space-y-4">
      <h2 className="text-lg font-semibold">Orders</h2>
      {state.status === 'loading' && <p role="status">Loading orders…</p>}
      {state.status === 'failed' && <AdminReadError message={state.message} retry={refresh} />}
      {state.status === 'ready' && (
        <>
          <Button variant="secondary" onClick={refresh}>Refresh orders</Button>
          {state.orders.length === 0 && <p>No orders yet.</p>}
          {state.orders.map(order => (
            <article key={order.orderId} aria-label={`Order ${order.orderId}`} className="space-y-3 rounded-md border border-border bg-surface p-4">
              <h3 className="break-all font-semibold">Order {order.orderId}</h3>
              <p>Buyer: {order.buyerId}</p>
              {order.ownerId !== order.buyerId && <p>Recipient: {order.ownerId}</p>}
              <p>Purchased at: <TimeText timestamp={order.purchasedAt} /></p>
              <p>Payment status: <strong>{order.paymentStatus}</strong></p>
              <p>Total (minor units): {order.totalMinor}</p>
              <ul aria-label="Order items" className="space-y-2">
                {order.items.map(item => (
                  <li key={item.stockId} className="rounded-md border border-border p-3">
                    <p className="font-medium">{item.offerName}</p>
                    <p className="break-all">Card: {item.stockId}</p>
                    <p>Type: {item.stockType}</p>
                    <p>{item.stockType === 'pooled' ? `Quantity: ${item.quantity}` : `Serials: ${item.serials.join(', ')}`}</p>
                  </li>
                ))}
              </ul>
              <h4 className="font-semibold">Webhook history</h4>
              {order.webhookEvents.length === 0 ? <p>No webhook events.</p> : (
                <ol aria-label="Webhook history" className="space-y-2">
                  {order.webhookEvents.map(event => (
                    <li key={event.eventId} className="break-all rounded-md border border-border p-3">
                      <p>Event: {event.eventId}</p>
                      <p>Type: {event.type}</p>
                      <p>Outcome: {event.outcome}</p>
                      <p>Received at: <TimeText timestamp={event.receivedAt} /></p>
                    </li>
                  ))}
                </ol>
              )}
            </article>
          ))}
        </>
      )}
    </section>
  );
};
