import { request } from './client';

export type CheckoutStatus = 'in_progress' | 'failed' | 'confirmed' | 'expired';
export type RefundStatus = 'pending' | 'succeeded' | 'failed';

export interface Checkout {
  checkoutId: string;
  reservationId: string;
  status: CheckoutStatus;
  checkoutUrl?: string;
  orderId?: string;
  refundStatus?: RefundStatus;
}

export async function createCheckout(reservationId: string, key: string, signal: AbortSignal): Promise<string> {
  const response = await request('/api/checkouts', {
    method: 'POST', body: { reservationId }, headers: { 'Idempotency-Key': key }, signal,
  });
  const payload: unknown = await response.json();
  if ((response.status === 200 || response.status === 201) && payload && typeof payload === 'object'
    && 'checkoutId' in payload && typeof payload.checkoutId === 'string' && payload.checkoutId.length > 0) {
    return payload.checkoutId;
  }
  throw new Error('The server returned an invalid checkout.');
}

export async function getCheckout(checkoutId: string, reservationId: string, signal: AbortSignal): Promise<Checkout> {
  const response = await request(`/api/checkouts/${encodeURIComponent(checkoutId)}`, { signal });
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object') throw new Error('The server returned an invalid checkout.');
  const checkout = value as Record<string, unknown>;
  if (checkout.checkoutId !== checkoutId || checkout.reservationId !== reservationId
    || !isCheckoutStatus(checkout.status) || !isOptionalId(checkout.orderId)
    || !isOptionalRefundStatus(checkout.refundStatus) || !isOptionalUrl(checkout.checkoutUrl)) {
    throw new Error('The server returned an invalid checkout.');
  }
  return checkout as unknown as Checkout;
}

function isCheckoutStatus(value: unknown): value is CheckoutStatus {
  return value === 'in_progress' || value === 'failed' || value === 'confirmed' || value === 'expired';
}

function isOptionalRefundStatus(value: unknown): value is RefundStatus | undefined {
  return value === undefined || value === 'pending' || value === 'succeeded' || value === 'failed';
}

function isOptionalId(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length > 0);
}

function isOptionalUrl(value: unknown): value is string | undefined {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
