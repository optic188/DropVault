import { useState } from 'react';
import { listAdminOffers } from '@/api/adminOffers';
import type { AdminOffer, CreatedOffer } from '@/api/adminOffers';
import { AreaPage } from '@/pages/AreaPage';
import { AdminReadError } from './AdminReadError';
import { AdminOfferStocks } from './AdminOfferStocks';
import { AdminOfferTable } from './AdminOfferTable';
import { AdminOrders } from './AdminOrders';
import { CreateOfferForm } from './CreateOfferForm';
import { useAdminPolling } from './useAdminRequests';

export const BackOfficePage = () => {
  const catalog = useAdminPolling(listAdminOffers, 'Could not load offers.');
  const [selectedOffer, setSelectedOffer] = useState<Pick<AdminOffer, 'id' | 'name'>>();
  const [stockVersion, setStockVersion] = useState(0);

  const handleOfferCreated = (offer: CreatedOffer) => {
    setSelectedOffer({ id: offer.id, name: offer.name });
    catalog.refresh();
  };

  const handleStockCreated = () => {
    setStockVersion(version => version + 1);
    catalog.refresh();
  };

  return (
    <AreaPage title="Back office" className="max-w-6xl">
      <div className="mt-6 space-y-6">
        {!catalog.data && !catalog.error && <p role="status">Loading offers…</p>}
        {catalog.error && <AdminReadError message={catalog.error} retry={catalog.refresh} />}
        {catalog.data && <CreateOfferForm games={catalog.data.games} onCreated={handleOfferCreated} />}
        <section className="space-y-3" aria-label="Offers">
          <h2 className="text-lg font-semibold">Offers</h2>
          {catalog.data?.offers.length === 0 && <p>No offers yet.</p>}
          {catalog.data && catalog.data.offers.length > 0 && (
            <AdminOfferTable offers={catalog.data.offers} selectedOfferId={selectedOffer?.id} onSelect={setSelectedOffer} />
          )}
          {!selectedOffer && Boolean(catalog.data?.offers.length) && <p>Select an offer to view its stock cards.</p>}
        </section>
        {selectedOffer && (
          <AdminOfferStocks key={selectedOffer.id} offer={selectedOffer} dataVersion={stockVersion} onStockCreated={handleStockCreated} />
        )}
        <AdminOrders />
      </div>
    </AreaPage>
  );
};
