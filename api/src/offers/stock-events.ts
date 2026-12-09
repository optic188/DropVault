import type { Response } from 'express';
import type { Pool } from 'pg';
import { ApiError } from '../middleware/api-errors.ts';
import { readOfferStockCounters } from './repository.ts';

export function createStockEvents(pool: Pool, now: () => Date) {
  const subscribers = new Map<string, Set<Response>>();
  const queues = new Map<string, Promise<void>>();
  const retries = new Map<string, { stockIds: Set<string>; timer: ReturnType<typeof setTimeout> }>();
  let closed = false;

  async function forOffer<T>(offerId: string, action: () => Promise<T>): Promise<T> {
    const previous = queues.get(offerId) ?? Promise.resolve();
    let release!: () => void;
    const running = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => running);
    queues.set(offerId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (queues.get(offerId) === tail) queues.delete(offerId);
    }
  }

  function retry(offerId: string, stockIds: string[]) {
    if (closed) return;
    const pending = retries.get(offerId);
    if (pending) {
      for (const stockId of stockIds) pending.stockIds.add(stockId);
      return;
    }
    const ids = new Set(stockIds);
    const timer = setTimeout(() => {
      retries.delete(offerId);
      void publish(offerId, [...ids]).catch(error => console.error('Stock update retry failed:', error));
    }, 100);
    retries.set(offerId, { stockIds: ids, timer });
  }

  async function publish(offerId: string, stockIds: string[]) {
    try {
      await forOffer(offerId, async () => {
        const listeners = subscribers.get(offerId);
        if (closed || !listeners?.size) return;
        const result = await readOfferStockCounters(pool, now(), offerId);
        if (!result) return;
        const changed = new Set(stockIds);
        for (const stock of result.stocks) {
          if (!changed.has(stock.id)) continue;
          const data = { offerId, stockId: stock.id, available: Number(stock.available) };
          const event = `event: stock.updated\ndata: ${JSON.stringify(data)}\n\n`;
          for (const listener of listeners) listener.write(event);
        }
      });
    } catch (error) {
      retry(offerId, stockIds);
      throw error;
    }
  }

  return {
    async subscribe(offerId: string, response: Response) {
      await forOffer(offerId, async () => {
        const result = await readOfferStockCounters(pool, now(), offerId);
        if (!result) throw new ApiError(404, 'NOT_FOUND', 'Offer not found.');
        if (closed || response.destroyed) {
          response.end();
          return;
        }
        response.status(200).set({
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        response.flushHeaders();
        const stocks = result.stocks.map(stock => ({ stockId: stock.id, available: Number(stock.available) }));
        response.write(`event: stock.snapshot\ndata: ${JSON.stringify({ offerId, stocks })}\n\n`);

        let listeners = subscribers.get(offerId);
        if (!listeners) {
          listeners = new Set();
          subscribers.set(offerId, listeners);
        }
        listeners.add(response);
        response.once('close', () => {
          listeners.delete(response);
          if (listeners.size === 0) subscribers.delete(offerId);
        });
      });
    },

    publish,

    async close() {
      closed = true;
      for (const retry of retries.values()) clearTimeout(retry.timer);
      retries.clear();
      for (const listeners of subscribers.values()) {
        for (const listener of listeners) {
          const socket = listener.socket;
          listener.end();
          socket?.end();
        }
      }
      subscribers.clear();
      await Promise.all(queues.values());
    },
  };
}

export type StockEvents = ReturnType<typeof createStockEvents>;
