import type { CatalogOffer } from '@/api/offers';
import { TextLink } from '@/components/ui/TextLink';
import { TimeText } from '@/components/ui/TimeText';

interface OfferTableProps {
  offers: CatalogOffer[];
  now: number;
}

const stateLabels: Record<CatalogOffer['state'], string> = {
  upcoming: 'Upcoming',
  live: 'Live',
  'sold out': 'Sold out',
  ended: 'Ended',
};

export const OfferTable = ({ offers, now }: OfferTableProps) => (
  <div
    role="region"
    aria-label="Offer catalog"
    tabIndex={0}
    className="overflow-x-auto rounded-md border border-border bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
  >
    <table className="w-full min-w-[48rem] text-left text-sm">
      <caption className="sr-only">Offers</caption>
      <thead className="bg-background">
        <tr className="border-b border-border [&>th]:px-3 [&>th]:py-3">
          <th scope="col">Offer</th>
          <th scope="col">Game</th>
          <th scope="col">Category</th>
          <th scope="col" className="text-right">Price (minor units)</th>
          <th scope="col">Opens (UTC)</th>
          <th scope="col">State</th>
          <th scope="col" className="text-right">Available</th>
        </tr>
      </thead>
      <tbody>
        {offers.map(offer => (
          <tr key={offer.id} className="border-b border-border last:border-b-0 [&>*]:px-3 [&>*]:py-3">
            <th scope="row" className="font-medium">
              <TextLink to={`/offers/${encodeURIComponent(offer.id)}`}>{offer.name}</TextLink>
            </th>
            <td>{offer.gameName}</td>
            <td>{offer.category}</td>
            <td className="text-right tabular-nums">{offer.priceMinor}</td>
            <td className="whitespace-nowrap tabular-nums">
              <TimeText timestamp={offer.dropOpensAt} />
            </td>
            <td>
              <span>{stateLabels[offer.state]}</span>
              {offer.state === 'upcoming' && (
                <div className="whitespace-nowrap tabular-nums">Opens in {formatCountdown(offer.dropOpensAt, now)}</div>
              )}
            </td>
            <td className="text-right tabular-nums">{offer.remainingStock}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

function formatCountdown(opensAt: string, now: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(opensAt) - now) / 1_000));
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return [hours, minutes, seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
}
