import type { APIRequestContext } from '@playwright/test';
import { expect, test } from '../fixtures.ts';

export type ProofStock = { label: string; available: number; reserved: number; sold: number };
export type ProofId = 'PF-01' | 'PF-02' | 'PF-03' | 'PF-04';

export async function readProofStock(admin: APIRequestContext, offerId: string, stockId: string, label: string): Promise<ProofStock> {
  const response = await admin.get(`/api/admin/offers/${offerId}/stocks`);
  expect(response.status()).toBe(200);
  const { stocks } = await response.json() as { stocks: {
    id: string; stockQuantity: number; available: number; reserved: number; sold: number;
  }[] };
  const stock = stocks.find(item => item.id === stockId);
  expect(stock).toBeDefined();
  const { available, reserved, sold, stockQuantity } = stock!;
  for (const value of [available, reserved, sold]) {
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  expect(reserved + sold).toBeLessThanOrEqual(stockQuantity);
  expect(available + reserved + sold).toBe(stockQuantity);
  return { label, available, reserved, sold };
}

export async function attachProofStock(id: ProofId, stocks: ProofStock[]) {
  if (stocks.length === 0) return;
  await test.info().attach('proof-stock', { contentType: 'application/json', body: JSON.stringify({ id, stocks }) });
}
