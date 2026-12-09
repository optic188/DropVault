import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { ApiError } from '@/api/client';
import { listOfferStocks, readStockEvent } from '@/api/offers';
import type { OfferStock } from '@/api/offers';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { TextLink } from '@/components/ui/TextLink';
import { AreaPage } from '@/pages/AreaPage';
import { useSession } from '@/session/context';
import { ReservationForm } from './ReservationForm';

type StockListState =
  | { status: 'loading' }
  | { status: 'not-found' }
  | { status: 'failed' }
  | { status: 'ready'; stocks: OfferStock[] };

interface OfferStocksPageProps {
  offerId?: string;
}

export const OfferStocksRoute = () => {
  const { pathname } = useLocation();
  const offerId = readOfferId(pathname);
  return <OfferStocksPage key={offerId} offerId={offerId} />;
};

const OfferStocksPage = ({ offerId }: OfferStocksPageProps) => {
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [inventory, setInventory] = useState<StockListState>({ status: offerId ? 'loading' : 'not-found' });
  const [attempt, setAttempt] = useState(0);
  const versions = useRef(new Map<string, number>());
  const quantities = useRef(new Map<string, number>());
  const ready = inventory.status === 'ready';

  const stockVersion = useCallback((stockId: string) => versions.current.get(stockId) ?? 0, []);
  const stockVersions = useCallback(() => new Map(versions.current), []);

  const updateSerialAvailability = useCallback((stockId: string, available: number, version: number) => {
    setInventory(current => {
      if (current.status !== 'ready' || stockVersion(stockId) !== version) return current;
      return { ...current, stocks: current.stocks.map(stock => stock.id === stockId ? { ...stock, available } : stock) };
    });
  }, [stockVersion]);

  const updateStocks = useCallback((stocks: OfferStock[], startedAt: Map<string, number>) => {
    quantities.current = new Map(stocks.map(stock => [stock.id, stock.stockQuantity]));
    setInventory(current => {
      if (current.status !== 'ready') return current;
      const previous = new Map(current.stocks.map(stock => [stock.id, stock]));
      return { ...current, stocks: stocks.map(stock => {
        const old = previous.get(stock.id);
        return old && stockVersion(stock.id) !== (startedAt.get(stock.id) ?? 0)
          ? { ...stock, available: old.available } : stock;
      }) };
    });
  }, [stockVersion]);

  useEffect(() => {
    if (!offerId || !session) return;
    const controller = new AbortController();
    const { signal } = controller;

    const loadStocks = async () => {
      try {
        const stocks = await listOfferStocks(offerId, signal).catch(async (error: unknown) => {
          if (signal.aborted || !(error instanceof ApiError && error.code === 'FORBIDDEN')) throw error;
          const currentSession = await getSession(signal);
          if (signal.aborted) return;
          if (currentSession.role === session.role) throw error;
          restoreSession(session);
        });
        if (stocks && !signal.aborted) {
          quantities.current = new Map(stocks.map(stock => [stock.id, stock.stockQuantity]));
          setInventory({ status: 'ready', stocks });
        }
      } catch (error) {
        if (signal.aborted) return;
        if (isUnauthenticated(error)) clearSession(session);
        else if (error instanceof ApiError && error.code === 'NOT_FOUND') setInventory({ status: 'not-found' });
        else setInventory({ status: 'failed' });
      }
    };

    void loadStocks();
    return () => controller.abort();
  }, [attempt, clearSession, offerId, restoreSession, session]);

  useEffect(() => {
    if (!offerId || !session || !ready) return;
    const controller = new AbortController();
    const source = new EventSource(`/api/offers/${encodeURIComponent(offerId)}/stock-events`);
    let checkingSession = false;

    function receive(type: 'stock.snapshot' | 'stock.updated', event: MessageEvent<string>) {
      if (controller.signal.aborted) return;
      const changes = readStockEvent(type, event.data, offerId!);
      if (!changes) return;
      const accepted = changes.filter(change => {
        const quantity = quantities.current.get(change.stockId);
        return quantity !== undefined && change.available <= quantity;
      });
      for (const change of accepted) versions.current.set(change.stockId, stockVersion(change.stockId) + 1);
      if (!accepted.length) return;
      const available = new Map(accepted.map(change => [change.stockId, change.available]));
      setInventory(current => current.status !== 'ready' ? current : {
        ...current,
        stocks: current.stocks.map(stock => available.has(stock.id) ? { ...stock, available: available.get(stock.id)! } : stock),
      });
    }

    source.addEventListener('stock.snapshot', event => receive('stock.snapshot', event as MessageEvent<string>));
    source.addEventListener('stock.updated', event => receive('stock.updated', event as MessageEvent<string>));
    source.addEventListener('error', () => {
      if (checkingSession || controller.signal.aborted) return;
      checkingSession = true;
      void getSession(controller.signal).then(current => {
        if (!controller.signal.aborted && (current.role !== session.role || current.userId !== session.userId)) {
          restoreSession(session);
        }
      }).catch((failure: unknown) => {
        if (!controller.signal.aborted && isUnauthenticated(failure)) clearSession(session);
      }).finally(() => { checkingSession = false; });
    });
    return () => {
      controller.abort();
      source.close();
    };
  }, [clearSession, offerId, ready, restoreSession, session, stockVersion]);

  function retry() {
    setInventory({ status: 'loading' });
    setAttempt(value => value + 1);
  }

  return (
    <AreaPage title="Offer stocks">
      <div className="mt-6 space-y-4">
        <TextLink to="/">Back to catalog</TextLink>
        {offerId && <p className="break-all text-sm">Offer {offerId}</p>}
        {inventory.status === 'loading' && <p role="status">Loading stock cards…</p>}
        {inventory.status === 'not-found' && <p role="alert" className="text-error">Offer not found.</p>}
        {inventory.status === 'failed' && (
          <div className="space-y-2">
            <p role="alert" className="text-error">Could not load stock cards.</p>
            <Button onClick={retry}>Try again</Button>
          </div>
        )}
        {inventory.status === 'ready' && (
          inventory.stocks.length === 0
            ? <p role="status">No stock cards yet.</p>
            : <ReservationForm offerId={offerId!} stocks={inventory.stocks} stockVersion={stockVersion}
                stockVersions={stockVersions} updateSerialAvailability={updateSerialAvailability} updateStocks={updateStocks} />
        )}
      </div>
    </AreaPage>
  );
};

function readOfferId(pathname: string): string | undefined {
  const segment = pathname.split('/').filter(Boolean).at(-1);
  if (!segment) return;
  try {
    // Decode the original segment once so a literal %2F in the ID remains part of that ID.
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}
