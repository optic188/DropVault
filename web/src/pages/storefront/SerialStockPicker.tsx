import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '@/api/client';
import { listStockSerials } from '@/api/offers';
import type { StockSerial } from '@/api/offers';
import { getSession, isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { SerialPicker } from '@/components/ui/SerialPicker';
import { useSession } from '@/session/context';

interface SerialStockPickerProps {
  stockId: string;
  selected: number[];
  onToggle: (serialNumber: number) => void;
  onSerialsRead: (stockId: string, serials: StockSerial[], version: number) => void;
  stockVersion: (stockId: string) => number;
}

export const SerialStockPicker = ({ stockId, selected, onToggle, onSerialsRead, stockVersion }: SerialStockPickerProps) => {
  const headingId = useId();
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [serials, setSerials] = useState<StockSerial[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<'not-found' | 'failed'>();
  const [attempt, setAttempt] = useState(0);
  const activeRequest = useRef<AbortController>(null);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const { signal } = controller;
    activeRequest.current = controller;
    const version = stockVersion(stockId);

    async function loadSerials() {
      try {
        const result = await listStockSerials(stockId, signal).catch(async (failure: unknown) => {
          if (signal.aborted || !(failure instanceof ApiError && failure.code === 'FORBIDDEN')) throw failure;
          const currentSession = await getSession(signal);
          if (signal.aborted) return;
          if (currentSession.role === session?.role) throw failure;
          restoreSession(session);
        });
        if (!result || signal.aborted) return;
        onSerialsRead(stockId, result, version);
        setSerials(result);
        setError(undefined);
        setLoading(false);
      } catch (failure) {
        if (signal.aborted) return;
        if (isUnauthenticated(failure)) {
          clearSession(session);
          return;
        }
        if (failure instanceof ApiError && failure.code === 'NOT_FOUND') {
          setSerials(undefined);
          setError('not-found');
        } else {
          setError('failed');
        }
        setLoading(false);
      }
    }

    void loadSerials();
    return () => controller.abort();
  }, [attempt, clearSession, onSerialsRead, restoreSession, session, stockId, stockVersion]);

  function refresh() {
    activeRequest.current?.abort();
    setError(undefined);
    setLoading(true);
    setAttempt(value => value + 1);
  }

  return (
    <section aria-labelledby={headingId} className="space-y-4 rounded-md border border-border bg-surface p-4">
      <div>
        <h2 id={headingId} className="text-lg font-semibold">Choose serial numbers</h2>
        <p className="break-all text-sm">Numbered stock {stockId}</p>
      </div>
      <Button variant="secondary" onClick={refresh}>Refresh</Button>
      {loading && <p role="status">{serials ? 'Refreshing serial numbers…' : 'Loading serial numbers…'}</p>}
      {error === 'not-found' && <p role="alert" className="text-error">Stock card not found.</p>}
      {error === 'failed' && <p role="alert" className="text-error">Could not load serial numbers. Use Refresh to try again.</p>}
      {serials && <SerialPicker serials={serials} selected={selected} onToggle={onToggle} />}
      {serials && <p role="status">Selected serials {selected.length ? selected.join(', ') : 'None'}</p>}
    </section>
  );
};
