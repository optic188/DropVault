import { useCallback, useId } from 'react';
import type { FormEvent } from 'react';
import { createStockCard, listAdminOfferStocks } from '@/api/adminOffers';
import type { AdminOffer } from '@/api/adminOffers';
import { Button } from '@/components/ui/Button';
import { SelectField } from '@/components/ui/SelectField';
import { TextField } from '@/components/ui/TextField';
import { AdminReadError } from './AdminReadError';
import { useAdminPolling, useAdminSubmission } from './useAdminRequests';

interface AdminOfferStocksProps {
  offer: Pick<AdminOffer, 'id' | 'name'>;
  dataVersion: number;
  onStockCreated: () => void;
}

export const AdminOfferStocks = ({ offer, dataVersion, onStockCreated }: AdminOfferStocksProps) => {
  const { id, name } = offer;
  const headingId = useId();
  const loadCards = useCallback((signal: AbortSignal) => listAdminOfferStocks(id, signal), [id]);
  const cards = useAdminPolling(loadCards, 'Could not load stock cards.', dataVersion);
  const { error, saving, submit, setError } = useAdminSubmission();

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const stockType = values.get('stockType');
    if (stockType !== 'pooled' && stockType !== 'numbered') {
      setError('Choose a stock type.');
      return;
    }

    await submit(async () => {
      await createStockCard(id, { stockType, stockQuantity: Number(values.get('stockQuantity')) });
      form.reset();
      onStockCreated();
    }, 'Could not add the stock card.');
  };

  return (
    <section aria-labelledby={headingId} className="space-y-4 rounded-md border border-border bg-surface p-4">
      <h2 id={headingId} className="text-lg font-semibold">Stock cards for {name}</h2>
      {!cards.data && !cards.error && <p role="status">Loading stock cards…</p>}
      {cards.error && <AdminReadError message={cards.error} retry={cards.refresh} />}
      {cards.data?.length === 0 && <p>No stock cards yet.</p>}
      {cards.data && cards.data.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[31rem] text-left text-sm">
            <caption className="sr-only">Stock cards</caption>
            <thead className="bg-background">
              <tr className="border-b border-border [&>th]:p-2">
                <th scope="col">Stock type</th>
                <th scope="col" className="text-right">Quantity</th>
                <th scope="col" className="text-right">Available</th>
                <th scope="col" className="text-right">Reserved</th>
                <th scope="col" className="text-right">Sold</th>
              </tr>
            </thead>
            <tbody>
              {cards.data.map(card => (
                <tr key={card.id} className="border-b border-border [&>*]:p-2">
                  <th scope="row">
                    <span className="capitalize">{card.stockType}</span>
                    <span className="block break-all text-xs font-normal">{card.id}</span>
                  </th>
                  <td className="text-right tabular-nums">{card.stockQuantity}</td>
                  <td className="text-right tabular-nums">{card.available}</td>
                  <td className="text-right tabular-nums">{card.reserved}</td>
                  <td className="text-right tabular-nums">{card.sold}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form onSubmit={handleSubmit}>
        <fieldset disabled={saving} className="grid gap-4 sm:grid-cols-3">
          <SelectField label="Stock type" name="stockType" defaultValue="pooled">
            <option value="pooled">Pooled</option>
            <option value="numbered">Numbered</option>
          </SelectField>
          <TextField label="Quantity" name="stockQuantity" type="number" min="1" required />
          <Button className="self-end" type="submit">{saving ? 'Adding…' : 'Add stock card'}</Button>
        </fieldset>
        {error && <p role="alert" className="mt-3 text-error">{error}</p>}
      </form>
    </section>
  );
};
