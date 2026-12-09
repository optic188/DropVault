import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { ApiError } from '@/api/client';
import { listOfferStocks, listStockSerials } from '@/api/offers';
import type { OfferStock, StockSerial } from '@/api/offers';
import { createReservation } from '@/api/reservations';
import type { ReservationRequest } from '@/api/reservations';
import { getSession, isUnauthenticated } from '@/api/session';
import type { Session } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/TextField';
import { useSession } from '@/session/context';
import { SerialStockPicker } from './SerialStockPicker';

type DraftSelection =
  | { mode: 'pooled'; quantity: string }
  | { mode: 'serials'; serials: number[] }
  | { mode: 'any_available' };

type DraftSelections = Record<string, DraftSelection | undefined>;

interface ReservationFormProps {
  offerId: string;
  stocks: OfferStock[];
  stockVersion: (stockId: string) => number;
  stockVersions: () => Map<string, number>;
  updateSerialAvailability: (stockId: string, available: number, version: number) => void;
  updateStocks: (stocks: OfferStock[], startedAt: Map<string, number>) => void;
}

export const ReservationForm = ({ offerId, stocks, stockVersion, stockVersions, updateSerialAvailability, updateStocks }: ReservationFormProps) => {
  const navigate = useNavigate();
  const { state: sessionState, clearSession, restoreSession } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [selections, setSelections] = useState<DraftSelections>({});
  const [recipientId, setRecipientId] = useState('');
  const [selectedStockId, setSelectedStockId] = useState<string>();
  const [pickerVersion, setPickerVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const activeStockId = useRef<string | undefined>(undefined);
  const activeRequest = useRef<AbortController>(null);
  const inFlight = useRef(false);

  useEffect(() => () => activeRequest.current?.abort(), []);

  const onSerialsRead = useCallback((stockId: string, serials: StockSerial[], version: number) => {
    if (activeStockId.current !== stockId) return;
    const available = serials.filter(serial => serial.state === 'free').length;
    updateSerialAvailability(stockId, available, version);
    setSelections(current => reconcileSerials(current, stockId, serials));
  }, [updateSerialAvailability]);

  function chooseStock(stockId: string) {
    const next = activeStockId.current === stockId ? undefined : stockId;
    activeStockId.current = next;
    setSelectedStockId(next);
  }

  function toggleSerial(stockId: string, number: number) {
    setSelections(current => {
      const currentSelection = current[stockId];
      const serials = currentSelection?.mode === 'serials' ? currentSelection.serials : [];
      const next = serials.includes(number)
        ? serials.filter(serial => serial !== number)
        : [...serials, number].sort((left, right) => left - right);
      return { ...current, [stockId]: { mode: 'serials', serials: next } };
    });
  }

  async function handleSessionFailure(failure: unknown, session: Session, signal: AbortSignal): Promise<boolean> {
    if (isUnauthenticated(failure)) {
      clearSession(session);
      return true;
    }
    if (!(failure instanceof ApiError && failure.code === 'FORBIDDEN')) return false;
    try {
      const currentSession = await getSession(signal);
      if (signal.aborted) return true;
      if (currentSession.role !== session.role) restoreSession(session);
      else setError('Could not create the reservation.');
    } catch (sessionFailure) {
      if (isUnauthenticated(sessionFailure)) clearSession(session);
      else if (!signal.aborted) setError('Could not check your session.');
    }
    return true;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !session) return;
    const items: ReservationRequest['items'] = [];
    for (const stock of stocks) {
      const selection = selections[stock.id];
      if (!selection) continue;
      if (selection.mode === 'pooled') {
        const quantity = Number(selection.quantity);
        if (!Number.isSafeInteger(quantity) || quantity <= 0) {
          setError('Enter a positive whole quantity.');
          return;
        }
        items.push({ stockId: stock.id, selection: { mode: 'pooled', quantity } });
      } else if (selection.mode === 'any_available') {
        items.push({ stockId: stock.id, selection });
      } else if (selection.serials.length > 0) {
        items.push({ stockId: stock.id, selection });
      }
    }
    if (items.length === 0) {
      setError('Choose a quantity or serial number.');
      return;
    }

    const controller = new AbortController();
    activeRequest.current = controller;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    const recipient = recipientId.trim();
    try {
      const result = await createReservation({ ...(recipient ? { recipientId: recipient } : {}), items }, controller.signal);
      if (!controller.signal.aborted) navigate(`/checkout/${encodeURIComponent(result.reservationId)}`);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (await handleSessionFailure(failure, session, controller.signal)) {
        return;
      }
      if (failure instanceof ApiError && failure.code === 'STOCK_UNAVAILABLE') {
        try {
          const numbered = items.filter(item => item.selection.mode !== 'pooled');
          const startedAt = stockVersions();
          const [currentStocks, serials] = await Promise.all([
            listOfferStocks(offerId, controller.signal),
            Promise.all(numbered.map(item => listStockSerials(item.stockId, controller.signal))),
          ]);
          if (controller.signal.aborted) return;
          const availability = new Map(numbered.map((item, index) => [
            item.stockId, serials[index].filter(serial => serial.state === 'free').length,
          ]));
          updateStocks(currentStocks.map(stock => (
            availability.has(stock.id) ? { ...stock, available: availability.get(stock.id)! } : stock
          )), startedAt);
          setSelections(current => numbered.reduce((updated, item, index) => (
            reconcileSerials(updated, item.stockId, serials[index])
          ), current));
          setPickerVersion(version => version + 1);
          setError('Some selected stock is no longer available. Review the updated availability.');
        } catch (refreshFailure) {
          if (controller.signal.aborted || await handleSessionFailure(refreshFailure, session, controller.signal)) return;
          setError('Some selected stock is unavailable. Could not refresh availability.');
        }
      } else if (failure instanceof ApiError && failure.code === 'PURCHASE_LIMIT_REACHED') {
        setError('The purchase limit has been reached.');
      } else if (failure instanceof ApiError && failure.code === 'OFFER_NOT_LIVE') {
        setError('This offer is not currently on sale.');
      } else if (failure instanceof ApiError && failure.code === 'INVALID_RECIPIENT') {
        setError('Choose an existing player as the recipient.');
      } else {
        setError('Could not create the reservation. Try again.');
      }
    } finally {
      inFlight.current = false;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const currentSelection = selectedStockId ? selections[selectedStockId] : undefined;
  const selectedSerials = currentSelection?.mode === 'serials' ? currentSelection.serials : [];

  return (
    <form onSubmit={submit} className="space-y-4">
      <fieldset disabled={busy} className="space-y-4">
        <ul aria-label="Stock cards" className="grid list-none gap-4 sm:grid-cols-2">
          {stocks.map(stock => {
            const selection = selections[stock.id];
            return (
              <li key={stock.id} className="space-y-3 rounded-md border border-border bg-surface p-4">
                <div>
                  <h2 className="text-lg font-semibold">{stock.stockType === 'pooled' ? 'Pooled' : 'Numbered'}</h2>
                  <p className="break-all text-sm">{stock.id}</p>
                </div>
                <dl className="grid grid-cols-2 gap-3">
                  <div><dt>Quantity</dt><dd className="tabular-nums">{stock.stockQuantity}</dd></div>
                  <div><dt>Available</dt><dd className="font-semibold tabular-nums">{stock.available}</dd></div>
                </dl>
                {stock.stockType === 'pooled' ? (
                  <TextField
                    label={`Quantity for ${stock.id}`} type="number" min="1" max="2147483647" step="1"
                    value={selection?.mode === 'pooled' ? selection.quantity : ''}
                    onChange={event => setSelections(current => ({
                      ...current, [stock.id]: event.target.value ? { mode: 'pooled', quantity: event.target.value } : undefined,
                    }))}
                  />
                ) : (
                  <div className="space-y-2">
                    <Button variant="secondary" aria-expanded={selectedStockId === stock.id} onClick={() => chooseStock(stock.id)}>
                      {selectedStockId === stock.id ? 'Hide serials' : 'Choose serials'}
                    </Button>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox" checked={selection?.mode === 'any_available'}
                        onChange={event => setSelections(current => ({
                          ...current, [stock.id]: event.target.checked ? { mode: 'any_available' } : undefined,
                        }))}
                      />
                      Choose any available for {stock.id}
                    </label>
                    {selection?.mode === 'serials' && selection.serials.length > 0 && (
                      <p className="text-sm">Card selection: {selection.serials.join(', ')}</p>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {selectedStockId && (
          <SerialStockPicker
            key={`${selectedStockId}:${pickerVersion}`} stockId={selectedStockId} selected={selectedSerials}
            onToggle={number => toggleSerial(selectedStockId, number)} onSerialsRead={onSerialsRead} stockVersion={stockVersion}
          />
        )}
        <TextField label="Recipient player ID (optional)" type="text" value={recipientId} onChange={event => setRecipientId(event.target.value)} />
        <Button type="submit">{busy ? 'Reserving…' : 'Reserve'}</Button>
      </fieldset>
      {error && <p role="alert" className="text-error">{error}</p>}
    </form>
  );
};

function reconcileSerials(selections: DraftSelections, stockId: string, serials: StockSerial[]): DraftSelections {
  const selected = selections[stockId];
  if (selected?.mode !== 'serials') return selections;
  const free = new Set(serials.filter(serial => serial.state === 'free').map(serial => serial.serialNumber));
  const remaining = selected.serials.filter(serial => free.has(serial));
  if (remaining.length === selected.serials.length) return selections;
  return { ...selections, [stockId]: { mode: 'serials', serials: remaining } };
}
