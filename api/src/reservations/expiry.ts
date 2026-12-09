import type { Pool } from 'pg';
import type { StockEvents } from '../offers/stock-events.ts';
import { releaseExpiredReservations } from './service.ts';

export function startReservationExpiry(pool: Pool, events: StockEvents, now: () => Date, intervalMs = 1_000) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let running = Promise.resolve();

  function schedule() {
    timer = setTimeout(() => {
      running = releaseExpiredReservations(pool, events, now)
        .catch(error => console.error('Reservation expiry failed:', error))
        .finally(() => { if (!stopped) schedule(); });
    }, intervalMs);
  }

  schedule();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
