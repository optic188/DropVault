import { readServerTime, request } from './client';

export type ReservationSelection =
  | { mode: 'pooled'; quantity: number }
  | { mode: 'serials'; serials: number[] }
  | { mode: 'any_available' };

export interface ReservationRequest {
  recipientId?: string;
  items: { stockId: string; selection: ReservationSelection }[];
}

export type ReservedItem =
  | { stockId: string; stockType: 'pooled'; unitPriceMinor: number; quantity: number }
  | { stockId: string; stockType: 'numbered'; unitPriceMinor: number; serials: number[] };

export interface Reservation {
  reservationId: string;
  items: ReservedItem[];
  totalMinor: number;
  status: 'active' | 'expired' | 'confirmed';
  expiresAt: string;
}

export interface ReservationClock {
  serverTimeMs: number;
  observedAtMs: number;
}

export async function createReservation(body: ReservationRequest, signal: AbortSignal): Promise<{ reservationId: string; expiresAt: string }> {
  const response = await request('/api/reservations', { method: 'POST', body, signal });
  const payload: unknown = await response.json();
  if (response.status === 201 && payload && typeof payload === 'object'
    && 'reservationId' in payload && typeof payload.reservationId === 'string'
    && 'expiresAt' in payload && isTimestamp(payload.expiresAt)) {
    return { reservationId: payload.reservationId, expiresAt: payload.expiresAt };
  }
  throw new Error('The server returned an invalid reservation.');
}

export async function getReservation(reservationId: string, signal: AbortSignal): Promise<{ reservation: Reservation; clock: ReservationClock }> {
  const response = await request(`/api/reservations/${encodeURIComponent(reservationId)}`, { signal });
  const clock = { observedAtMs: performance.now(), serverTimeMs: readServerTime(response) ?? Date.now() };
  const payload: unknown = await response.json();
  if (payload && typeof payload === 'object'
    && 'reservationId' in payload && payload.reservationId === reservationId
    && 'items' in payload && Array.isArray(payload.items) && payload.items.every(isReservedItem)
    && 'totalMinor' in payload && isNonNegativeInteger(payload.totalMinor)
    && 'status' in payload && (payload.status === 'active' || payload.status === 'expired' || payload.status === 'confirmed')
    && 'expiresAt' in payload && isTimestamp(payload.expiresAt)) {
    return {
      reservation: { reservationId, items: payload.items, totalMinor: payload.totalMinor, status: payload.status, expiresAt: payload.expiresAt },
      clock,
    };
  }
  throw new Error('The server returned an invalid reservation.');
}

function isReservedItem(value: unknown): value is ReservedItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (typeof item.stockId !== 'string' || !isNonNegativeInteger(item.unitPriceMinor)) return false;
  if (item.stockType === 'pooled') return isPositiveInteger(item.quantity);
  return item.stockType === 'numbered' && Array.isArray(item.serials) && item.serials.every(isPositiveInteger);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}
