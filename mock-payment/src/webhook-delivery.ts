import { createHmac } from 'node:crypto';

export type Delivery = { eventId: string; providerPaymentId: string; type: 'succeeded' | 'failed' };

export function createWebhookDelivery(secret: string, webhookUrlFor: (paymentId: string) => string | undefined) {
  const deliveries: (Delivery & { status: number })[] = [];
  async function deliver(event: Delivery) {
    const webhookUrl = webhookUrlFor(event.providerPaymentId);
    if (!webhookUrl) return 404;
    const body = JSON.stringify(event);
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const response = await fetch(webhookUrl, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Signature': signature }, body });
    deliveries.push({ ...event, status: response.status });
    await response.body?.cancel();
    return response.status;
  }
  return { deliver, deliveries };
}
