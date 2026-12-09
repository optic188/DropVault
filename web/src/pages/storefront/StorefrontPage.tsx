import { useEffect, useRef, useState } from 'react';
import { listOffers } from '@/api/offers';
import type { CatalogOffer, OfferFilters, OfferServerClockSample } from '@/api/offers';
import { isUnauthenticated } from '@/api/session';
import { Button } from '@/components/ui/Button';
import { AreaPage } from '@/pages/AreaPage';
import { useSession } from '@/session/context';
import { OfferFiltersForm } from './OfferFiltersForm';
import type { GameOption } from './OfferFiltersForm';
import { OfferTable } from './OfferTable';

type CatalogState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; offers: CatalogOffer[] };

type UpcomingOpening = { id: string; opensAt: number };
type CatalogClock = { sample?: OfferServerClockSample; lastEstimate?: number; lastMonotonicMs?: number; epoch: number; needsSync: boolean };
type OpeningCheck = { lastAttempt: number; correctionAt?: number; correctionUsed: boolean };
type CatalogQuery = { filters?: OfferFilters; refresh?: boolean; openingAttempts?: string[] };

// Recheck a deadline if the browser reaches it before the server does.
const OPENING_RETRY_MS = 5_000;
const MIN_CORRECTION_MS = 20;

export const StorefrontPage = () => {
  const { clearSession, state: sessionState } = useSession();
  const session = sessionState.status === 'signedIn' ? sessionState.session : undefined;
  const [catalog, setCatalog] = useState<CatalogState>({ status: 'loading' });
  const [games, setGames] = useState<GameOption[]>();
  const [query, setQuery] = useState<CatalogQuery>({});
  const [upcoming, setUpcoming] = useState<UpcomingOpening[]>([]);
  const [now, setNow] = useState(Date.now);
  const activeRequest = useRef<AbortController>(null);
  const pendingRequest = useRef(false);
  const lastOpeningChecks = useRef(new Map<string, OpeningCheck>());
  const clock = useRef<CatalogClock>({ epoch: 0, needsSync: false });
  const reschedule = useRef<() => void>(() => {});

  useEffect(() => {
    if (!session || upcoming.length === 0) return;
    let timer: number;

    function schedule() {
      window.clearTimeout(timer);
      const currentTime = estimatedServerTime(clock.current);
      const elapsedTime = performance.now();
      let delay = 1_000;
      if (clock.current.needsSync && !pendingRequest.current) delay = 1;
      for (const offer of upcoming) {
        const check = lastOpeningChecks.current.get(openingKey(offer));
        if (!check && offer.opensAt > currentTime) {
          delay = Math.min(delay, offer.opensAt - currentTime);
        } else if (!pendingRequest.current) {
          const nextAttempt = check ? (check.correctionAt ?? check.lastAttempt + OPENING_RETRY_MS) : Number.NEGATIVE_INFINITY;
          delay = Math.min(delay, Math.max(1, nextAttempt - elapsedTime));
        }
      }
      timer = window.setTimeout(tick, Math.max(1, delay));
    }

    function tick() {
      const currentTime = estimatedServerTime(clock.current);
      const elapsedTime = performance.now();
      setNow(currentTime);
      if (clock.current.needsSync && !pendingRequest.current) {
        pendingRequest.current = true;
        lastOpeningChecks.current.clear();
        setQuery(previous => ({ filters: previous.filters, refresh: true }));
      } else {
        const due = upcoming.filter(offer => offer.opensAt <= currentTime || lastOpeningChecks.current.has(openingKey(offer)));
        const ready = due.filter(offer => {
          const check = lastOpeningChecks.current.get(openingKey(offer));
          return !check || elapsedTime >= (check.correctionAt ?? check.lastAttempt + OPENING_RETRY_MS);
        });
        if (!pendingRequest.current && ready.length > 0) {
          pendingRequest.current = true;
          for (const offer of ready) {
            const key = openingKey(offer);
            const check = lastOpeningChecks.current.get(key);
            lastOpeningChecks.current.set(key, {
              lastAttempt: elapsedTime,
              correctionUsed: Boolean(check?.correctionUsed || check?.correctionAt !== undefined),
            });
          }
          setQuery(previous => ({ filters: previous.filters, refresh: true, openingAttempts: ready.map(openingKey) }));
        }
      }
      schedule();
    }

    reschedule.current = schedule;
    schedule();
    return () => {
      window.clearTimeout(timer);
      reschedule.current = () => {};
    };
  }, [session, upcoming]);

  useEffect(() => {
    const controller = new AbortController();
    activeRequest.current = controller;
    pendingRequest.current = true;

    async function loadOffers() {
      try {
        // The unfiltered response keeps deadlines even when the current state filter
        // hides upcoming offers. Read it first, then refresh the applied query.
        const baselineEpoch = clock.current.epoch;
        const baseline = query.refresh ? await listOffers(controller.signal) : undefined;
        if (controller.signal.aborted || activeRequest.current !== controller) return;
        if (baseline && clock.current.sample) estimatedServerTime(clock.current);
        const resultEpoch = baseline && !query.filters ? baselineEpoch : clock.current.epoch;
        const result = baseline && !query.filters ? baseline : await listOffers(controller.signal, query.filters);
        if (controller.signal.aborted || activeRequest.current !== controller) return;
        if (clock.current.sample) {
          estimatedServerTime(clock.current);
          if (clock.current.needsSync) lastOpeningChecks.current.clear();
        }
        const samples = [
          { sample: result.serverClock, epoch: resultEpoch },
          { sample: baseline?.serverClock, epoch: baselineEpoch },
        ];
        const sample = samples.find(candidate => candidate.epoch === clock.current.epoch
          && candidate.sample && validClockSample(candidate.sample))?.sample;
        if (sample) clock.current.sample = sample;
        const currentTime = estimatedServerTime(clock.current);
        clock.current.needsSync = !sample && (samples.some(candidate => candidate.sample)
          || resultEpoch !== clock.current.epoch);
        if (baseline || !result.filtered) {
          const openings = offerOpenings((baseline ?? result).offers);
          const keys = new Set(openings.map(openingKey));
          for (const key of lastOpeningChecks.current.keys()) if (!keys.has(key)) lastOpeningChecks.current.delete(key);
          const completedAt = performance.now();
          for (const offer of openings) {
            const key = openingKey(offer);
            const check = lastOpeningChecks.current.get(key);
            if (!check || !query.openingAttempts?.includes(key)) continue;
            // A sample must come from this request's response for this offer;
            // a newer contradictory state takes precedence over the baseline.
            const resultOffer = result.offers.find(item => item.id === offer.id);
            const baselineOffer = baseline?.offers.find(item => item.id === offer.id);
            const resultAgrees = !resultOffer || matchesOpening(resultOffer, offer);
            const resultSample = openingSample(resultOffer, offer, result.serverClock, resultEpoch, clock.current.epoch, check.lastAttempt);
            const baselineSample = openingSample(baselineOffer, offer, baseline?.serverClock, baselineEpoch, clock.current.epoch, check.lastAttempt);
            const observed = resultAgrees ? resultSample ?? baselineSample : undefined;
            if (!check.correctionUsed && check.correctionAt === undefined && observed) {
              const remaining = offer.opensAt - observed.serverTimeMs;
              const wait = Math.max(MIN_CORRECTION_MS, remaining);
              if (remaining > 0 && wait < OPENING_RETRY_MS) check.correctionAt = completedAt + wait;
            }
            // A slow read should not cause an immediate run of fallback retries.
            check.lastAttempt = completedAt;
          }
          setUpcoming(openings);
        }
        else setUpcoming(previous => mergeOpenings(previous, offerOpenings(result.offers)));
        if (!result.filtered) setGames(offerGames(result.offers));
        setNow(currentTime);
        setCatalog({ status: 'ready', offers: result.offers });
      } catch (error) {
        if (controller.signal.aborted || activeRequest.current !== controller) return;
        const completedAt = performance.now();
        for (const key of query.openingAttempts ?? []) {
          const check = lastOpeningChecks.current.get(key);
          if (check) check.lastAttempt = completedAt;
        }
        if (isUnauthenticated(error)) clearSession(session);
        else setCatalog({ status: 'failed' });
      } finally {
        if (activeRequest.current === controller) {
          activeRequest.current = null;
          pendingRequest.current = false;
          reschedule.current();
        }
      }
    }

    void loadOffers();
    return () => {
      controller.abort();
      if (activeRequest.current === controller) activeRequest.current = null;
    };
  }, [clearSession, query, session]);

  const requestOffers = (filters?: OfferFilters) => {
    // Keep an interrupted opening check in the replacement query, including
    // an unfiltered read when the new filter hides that offer.
    const openingAttempts = activeRequest.current ? query.openingAttempts : undefined;
    activeRequest.current?.abort();
    pendingRequest.current = true;
    setCatalog({ status: 'loading' });
    setQuery({ filters, refresh: Boolean(openingAttempts?.length), openingAttempts });
  };

  return (
    <AreaPage title="Storefront" className="max-w-6xl">
      <div className="mt-6">
        {games && <OfferFiltersForm games={games} onApply={requestOffers} />}
        {catalog.status === 'loading' && <p role="status">Loading offers…</p>}
        {catalog.status === 'failed' && (
          <div>
            <p role="alert" className="text-error">Could not load offers.</p>
            <Button className="mt-4" onClick={() => requestOffers(query.filters)}>Try again</Button>
          </div>
        )}
        {catalog.status === 'ready' && (
          catalog.offers.length === 0
            ? <p role="status">No offers found.</p>
            : <OfferTable offers={catalog.offers} now={now} />
        )}
      </div>
    </AreaPage>
  );
};

function offerGames(offers: CatalogOffer[]): GameOption[] {
  const namesById = new Map(offers.map(offer => [offer.gameId, offer.gameName]));
  return Array.from(namesById, ([id, name]) => ({ id, name }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function validClockSample(sample: OfferServerClockSample): boolean {
  return sample.timeOriginMs === performance.timeOrigin && performance.now() >= sample.requestStartedAtMs;
}

function estimatedServerTime(clock: CatalogClock): number {
  const elapsedTime = performance.now();
  if (!clock.sample) {
    // Old servers and contract mocks can omit the header. Only use wall time
    // for the first fallback; subsequent missing headers keep the last anchor.
    clock.sample = { serverTimeMs: Date.now(), requestStartedAtMs: elapsedTime, timeOriginMs: performance.timeOrigin };
  } else if (clock.sample.timeOriginMs !== performance.timeOrigin || elapsedTime < clock.sample.requestStartedAtMs
    || (clock.lastMonotonicMs !== undefined && elapsedTime < clock.lastMonotonicMs)) {
    // A changed time origin invalidates a monotonic reading; keep the last
    // estimate until an authoritative sample can be read again.
    clock.sample = { serverTimeMs: clock.lastEstimate ?? clock.sample.serverTimeMs, requestStartedAtMs: elapsedTime, timeOriginMs: performance.timeOrigin };
    clock.epoch += 1;
    clock.needsSync = true;
  }
  const estimate = clock.sample.serverTimeMs + Math.max(0, elapsedTime - clock.sample.requestStartedAtMs);
  clock.lastMonotonicMs = elapsedTime;
  clock.lastEstimate = estimate;
  return estimate;
}

function openingKey(offer: UpcomingOpening): string {
  return `${offer.id}:${offer.opensAt}`;
}

function matchesOpening(offer: CatalogOffer, opening: UpcomingOpening): boolean {
  return offer.state === 'upcoming' && earliestMillisecond(offer.dropOpensAt) === opening.opensAt;
}

function openingSample(
  offer: CatalogOffer | undefined, opening: UpcomingOpening, sample: OfferServerClockSample | undefined,
  sampleEpoch: number, currentEpoch: number, lastAttempt: number,
): OfferServerClockSample | undefined {
  return offer && matchesOpening(offer, opening) && sample && sampleEpoch === currentEpoch
    && validClockSample(sample) && sample.requestStartedAtMs >= lastAttempt ? sample : undefined;
}

function offerOpenings(offers: CatalogOffer[]): UpcomingOpening[] {
  return offers.filter(offer => offer.state === 'upcoming')
    .map(offer => ({ id: offer.id, opensAt: earliestMillisecond(offer.dropOpensAt) }))
    .filter(offer => Number.isFinite(offer.opensAt));
}

function earliestMillisecond(timestamp: string): number {
  const parsed = Date.parse(timestamp);
  const fraction = timestamp.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i)?.[1] ?? '';
  // Date.parse drops sub-millisecond digits; never ask the server early.
  return parsed + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0);
}

function mergeOpenings(previous: UpcomingOpening[], next: UpcomingOpening[]): UpcomingOpening[] {
  const openings = new Map(previous.map(offer => [offer.id, offer]));
  for (const offer of next) openings.set(offer.id, offer);
  return Array.from(openings.values());
}
