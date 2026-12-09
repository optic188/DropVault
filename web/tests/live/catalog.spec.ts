import { applyMigrations } from '../../../api/src/db/migrate.ts';
import { expect, test } from './fixtures.ts';

const sampleOffers = [
  {
    id: 'demo-offer-001', name: 'Ember Keep Starter Credits', gameName: 'Arena Legends',
    category: 'currency pack', priceMinor: 299, state: 'Upcoming',
  },
  {
    id: 'demo-offer-053', name: 'Night Run Field Kit', gameName: 'Neon Circuit',
    category: 'bundle', priceMinor: 799, state: 'Live',
  },
  {
    id: 'demo-offer-110', name: 'First Light Founders Bundle', gameName: 'Starfall Frontier',
    category: 'bundle', priceMinor: 3999, state: 'Ended',
  },
];

test('CAT-01 shows the seeded catalog after a player signs in', async ({ database, page, serverClock }) => {
  await applyMigrations(database, { seedDemo: true });
  const { rows } = await database.query<{ id: string; dropOpensAt: Date }>(`
    SELECT id, drop_opens_at AS "dropOpensAt" FROM offers WHERE id = ANY($1)
  `, [sampleOffers.map(offer => offer.id)]);
  const openingTimes = new Map(rows.map(offer => [offer.id, offer.dropOpensAt.getTime()]));
  const firstDrop = openingTimes.get('demo-offer-001');
  if (firstDrop === undefined) throw new Error('The seed drop is missing.');
  serverClock.set(new Date(firstDrop - 30_000));

  await page.goto('/');
  await page.getByLabel('Email').fill('player1@dropvault.test');
  await page.getByLabel('Password').fill('DropVault-Demo!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();

  const catalog = page.getByRole('table', { name: 'Offers' });
  await expect(catalog).toBeVisible();
  await expect(catalog.locator('tbody').getByRole('row')).toHaveCount(150);

  for (const offer of sampleOffers) {
    await expect(catalog.getByRole('cell', { name: offer.gameName, exact: true })).toHaveCount(50);
    const row = catalog.getByRole('row').filter({
      has: page.getByRole('rowheader', { name: offer.name, exact: true }),
    });
    const time = row.locator('time');
    const timestamp = (await time.textContent()) ?? '';
    expect(Date.parse(timestamp)).toBe(openingTimes.get(offer.id));
    await expect(time).toHaveAttribute('datetime', new Date(timestamp).toISOString());
    await expect(row.getByRole('cell')).toHaveText([
      offer.gameName, offer.category, String(offer.priceMinor), timestamp,
      offer.state === 'Upcoming' ? /^Upcoming\s*Opens in \d+:\d{2}:\d{2}$/ : offer.state, '60',
    ]);
  }
});
