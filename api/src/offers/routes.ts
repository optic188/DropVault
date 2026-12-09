import { parse as parseQueryString } from 'node:querystring';
import express from 'express';
import type { RequestHandler, Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { ApiError } from '../middleware/api-errors.ts';
import { requireSession } from '../middleware/session.ts';
import type { SessionLocals } from '../middleware/session.ts';
import type { SessionService } from '../users/service.ts';
import type { OpeningBound } from './repository.ts';
import type { StockEvents } from './stock-events.ts';
import { createOffer, createStock, listAdminOfferStocks, listAdminOffers, listCatalogOffers, listOfferStocks, listStockSerials } from './service.ts';

const enteredText = z.string().refine(value => value.trim().length > 0 && !value.includes('\0'));
const positiveInt = z.number().int().positive().max(2_147_483_647);
const saleTime = z.iso.datetime({ offset: true });
const offerCategory = z.enum(['currency pack', 'skin', 'bundle', 'battle pass']);
const minorPrice = z.int().nonnegative();
const queryPrice = z.string().regex(/^[0-9]+$/).transform(Number).pipe(minorPrice);
const isoYearPrefix = /^[+-]?\d+(?=-)/;
const openingTime = saleTime.or(z.iso.datetime({ offset: true, precision: -1 }));
const openingBound = z.string().refine(isOpeningTime).transform(splitOpeningBound);

const catalogQuery = z.strictObject({
  q: z.string().trim().refine(value => !value.includes('\0')).optional(),
  gameIds: z.union([enteredText, z.array(enteredText)])
    .transform(value => typeof value === 'string' ? [value] : value).optional(),
  category: offerCategory.optional(),
  state: z.enum(['upcoming', 'live', 'sold out', 'ended']).optional(),
  minPriceMinor: queryPrice.optional(),
  maxPriceMinor: queryPrice.optional(),
  dropOpensAtFrom: openingBound.optional(),
  dropOpensAtTo: openingBound.optional(),
}).refine(({ minPriceMinor, maxPriceMinor }) => (
  minPriceMinor === undefined || maxPriceMinor === undefined || minPriceMinor <= maxPriceMinor
));

const offerBody = z.object({
  gameId: enteredText,
  name: enteredText,
  category: offerCategory,
  priceMinor: minorPrice,
  dropOpensAt: saleTime,
  dropEndsAt: saleTime,
  perPlayerLimit: positiveInt,
});

const stockBody = z.object({
  stockType: z.enum(['pooled', 'numbered']),
  stockQuantity: positiveInt,
});

const json = express.json();
const parseJson: RequestHandler = (request, response, next) => {
  json(request, response, error => next(error ? new ApiError(400, 'VALIDATION_ERROR', 'Use a valid JSON body.') : undefined));
};

export function createOffersRouter(pool: Pool, sessions: SessionService, now: () => Date, stockEvents: StockEvents) {
  const router = express.Router();
  const adminOnly = requireSession(sessions, 'admin');
  const playerOnly = requireSession(sessions, 'player');

  router.get('/offers', playerOnly, async (request, response) => {
    const queryStart = request.url.indexOf('?');
    const query = queryStart === -1 ? '' : request.url.slice(queryStart + 1);
    // The default parser stops after 1,000 pairs, which can discard repeated gameIds.
    const parsed = catalogQuery.safeParse(parseQueryString(query, '&', '=', { maxKeys: 0 }));
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Check the catalog filters and their range bounds.');
    response.set('Cache-Control', 'no-store');
    const { observedAt, offers } = await listCatalogOffers(pool, now, parsed.data);
    response.set('X-DropVault-Server-Time', observedAt.toISOString());
    response.json({ offers });
  });

  router.get('/offers/:offerId/stocks', playerOnly, async (request, response) => {
    const offerId = readOfferId(request.params.offerId);
    response.set('Cache-Control', 'no-store');
    response.json(await listOfferStocks(pool, now(), offerId));
  });

  router.get('/offers/:offerId/stock-events', playerOnly, async (request, response) => {
    const offerId = request.params.offerId;
    if (typeof offerId !== 'string' || offerId.includes('\0')) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid offer ID.');
    }
    await stockEvents.subscribe(offerId, response);
  });

  router.get('/stocks/:stockId/serials', playerOnly, async (request, response: Response<unknown, SessionLocals>) => {
    const stockId = readStockId(request.params.stockId);
    response.set('Cache-Control', 'no-store');
    response.json(await listStockSerials(pool, now(), stockId, response.locals.session.userId));
  });

  router.get('/admin/offers', adminOnly, async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    response.json(await listAdminOffers(pool, now()));
  });

  router.get('/admin/offers/:offerId/stocks', adminOnly, async (request, response) => {
    const offerId = readOfferId(request.params.offerId);
    response.set('Cache-Control', 'no-store');
    response.json(await listAdminOfferStocks(pool, now(), offerId));
  });

  router.post('/offers', adminOnly, parseJson, async (request, response) => {
    const parsed = offerBody.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Check the offer fields.');
    response.status(201).json(await createOffer(pool, parsed.data));
  });

  router.post('/offers/:offerId/stocks', adminOnly, parseJson, async (request, response) => {
    const offerId = readOfferId(request.params.offerId);
    const parsed = stockBody.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Check the stock type and quantity.');
    const { stockType, stockQuantity } = parsed.data;
    response.status(201).json(await createStock(pool, offerId, stockType, stockQuantity));
  });

  return router;
}

function readOfferId(value: unknown) {
  const parsed = enteredText.safeParse(value);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid offer ID.');
  return parsed.data;
}

function readStockId(value: unknown) {
  const parsed = enteredText.safeParse(value);
  if (!parsed.success) throw new ApiError(400, 'VALIDATION_ERROR', 'Use a valid stock ID.');
  return parsed.data;
}

function isOpeningTime(value: string) {
  if (value.startsWith('-000000-')) return false;
  // Validate expanded ISO years against an equivalent year in the Gregorian 400-year cycle.
  const validationDate = value.replace(/^[+-]\d{6}(?=-)/, year => String(2400 + Number(year) % 400));
  return openingTime.safeParse(validationDate).success;
}

function splitOpeningBound(value: string): OpeningBound {
  // Keep the fractional tail separate so PostgreSQL does not round the bound.
  const fraction = /\.(\d{6})(\d+)/.exec(value);
  const instant = fraction ? value.replace(fraction[0], `.${fraction[1]}`) : value;
  const isoYear = Number(isoYearPrefix.exec(instant)?.[0]);
  // PostgreSQL uses 1 BC for ISO year zero.
  const calendarYear = isoYear > 0 ? isoYear : 1 - isoYear;
  const postgresInstant = instant.replace(isoYearPrefix, String(calendarYear).padStart(4, '0'));
  return {
    microsecondInstant: isoYear > 0 ? postgresInstant : `${postgresInstant} BC`,
    subMicrosecondDigits: fraction?.[2].replace(/0+$/, '') ?? '',
  };
}
