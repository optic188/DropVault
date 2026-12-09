import { useId } from 'react';
import type { FormEvent } from 'react';
import { createOffer } from '@/api/adminOffers';
import type { AdminGame, CreatedOffer } from '@/api/adminOffers';
import { offerCategories } from '@/api/offers';
import { Button } from '@/components/ui/Button';
import { SelectField } from '@/components/ui/SelectField';
import { TextField } from '@/components/ui/TextField';
import { useAdminSubmission } from './useAdminRequests';

interface CreateOfferFormProps {
  games: AdminGame[];
  onCreated: (offer: CreatedOffer) => void;
}

export const CreateOfferForm = ({ games, onCreated }: CreateOfferFormProps) => {
  const headingId = useId();
  const { error, saving, setError, submit } = useAdminSubmission();

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const gameId = String(values.get('gameId') ?? '');
    const name = String(values.get('name') ?? '').trim();
    const category = offerCategories.find(option => option === values.get('category'));
    if (!gameId || !name || !category) {
      setError('Choose a game and category, and enter an offer name.');
      return;
    }

    const opens = new Date(`${values.get('dropOpensAt')}Z`);
    const ends = new Date(`${values.get('dropEndsAt')}Z`);
    if (!(opens.getTime() < ends.getTime())) {
      setError('Enter valid UTC times with the end after the opening.');
      return;
    }

    await submit(async () => {
      const offer = await createOffer({
        gameId, name, category, priceMinor: Number(values.get('priceMinor')),
        dropOpensAt: opens.toISOString(), dropEndsAt: ends.toISOString(), perPlayerLimit: Number(values.get('perPlayerLimit')),
      });
      form.reset();
      onCreated(offer);
    }, 'Could not create the offer.');
  };

  return (
    <section aria-labelledby={headingId} className="space-y-4 rounded-md border border-border bg-surface p-4">
      <h2 id={headingId} className="text-lg font-semibold">Create offer</h2>
      {games.length === 0 ? <p>No games are available.</p> : (
        <form onSubmit={handleSubmit}>
          <fieldset disabled={saving} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <SelectField label="Game" name="gameId" required defaultValue="">
              <option value="" disabled>Choose a game</option>
              {games.map(game => <option key={game.id} value={game.id}>{game.name}</option>)}
            </SelectField>
            <TextField label="Offer name" name="name" type="text" required />
            <SelectField label="Category" name="category" required defaultValue="">
              <option value="" disabled>Choose a category</option>
              {offerCategories.map(category => <option key={category} value={category}>{category}</option>)}
            </SelectField>
            <TextField label="Price (minor units)" name="priceMinor" type="number" min="0" max={Number.MAX_SAFE_INTEGER} required />
            <TextField label="Opens (UTC)" name="dropOpensAt" type="datetime-local" step="1" required />
            <TextField label="Ends (UTC)" name="dropEndsAt" type="datetime-local" step="1" required />
            <TextField label="Limit per player" name="perPlayerLimit" type="number" min="1" required />
            <Button className="self-end" type="submit">{saving ? 'Creating…' : 'Create offer'}</Button>
          </fieldset>
          {error && <p role="alert" className="mt-3 text-error">{error}</p>}
        </form>
      )}
    </section>
  );
};
