import type { AdminOffer } from '@/api/adminOffers';
import { Button } from '@/components/ui/Button';
import { TimeText } from '@/components/ui/TimeText';

interface AdminOfferTableProps {
  offers: AdminOffer[];
  selectedOfferId?: string;
  onSelect: (offer: AdminOffer) => void;
}

export const AdminOfferTable = ({ offers, selectedOfferId, onSelect }: AdminOfferTableProps) => (
  <div
    role="region"
    aria-label="Offer list"
    tabIndex={0}
    className="max-h-96 overflow-auto rounded-md border border-border bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
  >
    <table className="w-full min-w-[57rem] text-left text-sm">
      <caption className="sr-only">Offers</caption>
      <thead className="sticky top-0 z-10 bg-background">
        <tr className="border-b border-border [&>th]:px-3 [&>th]:py-3">
          <th scope="col">Offer</th>
          <th scope="col">Game</th>
          <th scope="col">State</th>
          <th scope="col">Opens</th>
          <th scope="col">Ends</th>
          <th scope="col" className="text-right">Available</th>
          <th scope="col" className="text-right">Reserved</th>
          <th scope="col" className="text-right">Sold</th>
        </tr>
      </thead>
      <tbody>
        {offers.map(offer => {
          const selected = offer.id === selectedOfferId;
          return (
            <tr key={offer.id} className="border-b border-border last:border-b-0 [&>*]:px-3 [&>*]:py-2">
              <th scope="row">
                <Button aria-pressed={selected} variant={selected ? 'primary' : 'secondary'} className="text-left" onClick={() => onSelect(offer)}>
                  {offer.name}
                </Button>
              </th>
              <td>{offer.game.name}</td>
              <td className="capitalize">{offer.state}</td>
              <td className="whitespace-nowrap"><TimeText timestamp={offer.dropOpensAt} /></td>
              <td className="whitespace-nowrap"><TimeText timestamp={offer.dropEndsAt} /></td>
              <td className="text-right tabular-nums">{offer.stock.available}</td>
              <td className="text-right tabular-nums">{offer.stock.reserved}</td>
              <td className="text-right tabular-nums">{offer.stock.sold}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);
