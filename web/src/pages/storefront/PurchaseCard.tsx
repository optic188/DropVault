import type { Purchase } from '@/api/purchases';
import { TimeText } from '@/components/ui/TimeText';
import { QRCodeSVG } from '@/vendor/qrcode-react';

interface PurchaseCardProps {
  purchase: Purchase;
}

export const PurchaseCard = ({ purchase }: PurchaseCardProps) => (
  <article aria-label={`Purchase ${purchase.orderId}`} className="space-y-3 rounded-md border border-border bg-surface p-4">
    <h2 className="break-all font-semibold">Order {purchase.orderId}</h2>
    <p>Status: <strong>{purchase.status}</strong></p>
    <p>Purchased at: <TimeText timestamp={purchase.purchasedAt} /></p>
    <ul className="space-y-2">
      {purchase.items.map(item => (
        <li key={item.stockId} className="rounded-md border border-border p-3">
          <p className="font-medium">{item.offerName}</p>
          <p className="break-all">Card: {item.stockId}</p>
          <p>Type: {item.stockType}</p>
          <p>{item.stockType === 'pooled' ? `Quantity: ${item.quantity}` : `Serials: ${item.serials.join(', ')}`}</p>
        </li>
      ))}
    </ul>
    <p>Total (minor units): {purchase.totalMinor}</p>
    <p className="break-all">Receipt ID: {purchase.receiptId}</p>
    <QRCodeSVG value={purchase.receiptId} size={192} marginSize={4} role="img" aria-label={`Receipt QR for ${purchase.orderId}`} />
  </article>
);
