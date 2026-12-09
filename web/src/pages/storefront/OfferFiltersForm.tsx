import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { offerCategories, offerStates } from '@/api/offers';
import type { OfferFilters } from '@/api/offers';
import { Button } from '@/components/ui/Button';
import { SelectField } from '@/components/ui/SelectField';
import { TextField } from '@/components/ui/TextField';
import { OpeningTimeRange } from './OpeningTimeRange';

export interface GameOption {
  id: string;
  name: string;
}

interface OfferFiltersFormProps {
  games: readonly GameOption[];
  onApply: (filters?: OfferFilters) => void;
}

type RangeError = { range: 'price' | 'opening'; message: string };

export const OfferFiltersForm = ({ games, onApply }: OfferFiltersFormProps) => {
  const [error, setError] = useState<RangeError>();
  const errorId = useId();
  const priceError = error?.range === 'price' ? error.message : undefined;
  const openingError = error?.range === 'opening' ? error.message : undefined;

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const data = new FormData(event.currentTarget);
    const minPriceMinor = readPrice(data.get('minPriceMinor'));
    const maxPriceMinor = readPrice(data.get('maxPriceMinor'));
    const from = readUtc(data.get('dropOpensAtFrom'));
    const to = readUtc(data.get('dropOpensAtTo'));

    if (!isValidPrice(minPriceMinor) || !isValidPrice(maxPriceMinor)) {
      setError({ range: 'price', message: 'Enter a whole price of zero or more in minor units.' });
      return;
    }
    if (minPriceMinor !== undefined && maxPriceMinor !== undefined && minPriceMinor > maxPriceMinor) {
      setError({ range: 'price', message: 'Minimum price must be at or below maximum price.' });
      return;
    }
    if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime()))) {
      setError({ range: 'opening', message: 'Enter a valid UTC date and time.' });
      return;
    }
    if (from && to && from > to) {
      setError({ range: 'opening', message: 'Opening start must be at or before opening end.' });
      return;
    }

    setError(undefined);
    onApply({
      q: String(data.get('q') ?? ''),
      gameIds: data.getAll('gameIds').map(String),
      category: offerCategories.find(category => category === data.get('category')),
      state: offerStates.find(state => state === data.get('state')),
      minPriceMinor,
      maxPriceMinor,
      dropOpensAtFrom: from?.toISOString(),
      dropOpensAtTo: to?.toISOString(),
    });
  }

  function clear() {
    setError(undefined);
    onApply();
  }

  return (
    <form
      aria-label="Offer filters" onSubmit={apply} onReset={clear}
      className="mb-6 grid gap-4 rounded-md border border-border bg-surface p-4"
    >
      <div className="grid gap-3 md:grid-cols-3">
        <TextField name="q" label="Search offers" type="search" />
        <SelectField name="category" label="Category">
          <option value="">All categories</option>
          {offerCategories.map(category => <option key={category} value={category}>{category}</option>)}
        </SelectField>
        <SelectField name="state" label="State">
          <option value="">All states</option>
          {offerStates.map(state => <option key={state} value={state}>{state}</option>)}
        </SelectField>
      </div>
      {games.length > 0 && (
        <fieldset>
          <legend className="text-sm font-medium">Games</legend>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {games.map(game => (
              <label key={game.id} className="inline-flex min-h-8 items-center gap-2 text-sm">
                <input
                  type="checkbox" name="gameIds" value={game.id}
                  className="size-4 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                />
                {game.name}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <fieldset className="min-w-0 rounded-md border border-border px-3 pb-3">
          <legend className="px-1 text-sm font-medium">Price</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField
              label="Minimum price (minor units)" name="minPriceMinor" type="number" min={0} step={1} max={Number.MAX_SAFE_INTEGER}
              aria-invalid={Boolean(priceError) || undefined} aria-describedby={priceError ? errorId : undefined}
            />
            <TextField
              label="Maximum price (minor units)" name="maxPriceMinor" type="number" min={0} step={1} max={Number.MAX_SAFE_INTEGER}
              aria-invalid={Boolean(priceError) || undefined} aria-describedby={priceError ? errorId : undefined}
            />
          </div>
          {priceError && <p id={errorId} role="alert" className="mt-2 text-sm text-error">{priceError}</p>}
        </fieldset>
        <OpeningTimeRange error={openingError} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit">Apply filters</Button>
        <Button type="reset" variant="secondary">Clear filters</Button>
      </div>
    </form>
  );
};

function readPrice(value: FormDataEntryValue | null): number | undefined {
  return value === null || value === '' ? undefined : Number(value);
}

function isValidPrice(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

function readUtc(value: FormDataEntryValue | null): Date | undefined {
  return typeof value === 'string' && value !== '' ? new Date(`${value}Z`) : undefined;
}
