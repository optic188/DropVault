import { Navigate, Route, Routes, useLocation } from 'react-router';
import { Button } from '@/components/ui/Button';
import { SignInPage } from '@/pages/SignInPage';
import { BackOfficePage } from '@/pages/admin/BackOfficePage';
import { CheckoutRoute } from '@/pages/storefront/CheckoutPage';
import { GiftClaimPage } from '@/pages/storefront/GiftClaimPage';
import { OfferStocksRoute } from '@/pages/storefront/OfferStocksPage';
import { PurchasesPage } from '@/pages/storefront/PurchasesPage';
import { StorefrontPage } from '@/pages/storefront/StorefrontPage';
import { SessionProvider } from '@/session/SessionProvider';
import { VerifySessionOnReturn } from '@/session/VerifySessionOnReturn';
import { useSession } from '@/session/context';

const homePaths = { player: '/', admin: '/admin' };

const SessionRoutes = () => {
  const { state, restoreSession } = useSession();
  const location = useLocation();

  if (state.status === 'loading') {
    return (
      <main className="mx-auto max-w-md px-4 py-12">
        <p role="status">Checking your session…</p>
      </main>
    );
  }

  if (state.status === 'unavailable') {
    return (
      <main className="mx-auto max-w-md px-4 py-12">
        <p role="alert">Could not check your session.</p>
        <Button className="mt-4" onClick={() => restoreSession()}>Try again</Button>
      </main>
    );
  }

  const role = state.status === 'signedIn' ? state.session.role : undefined;
  const prior = readReturnTarget(location.state);
  const current = location.pathname === '/gifts/claim'
    ? { pathname: '/gifts/claim', hash: location.hash }
    : location.pathname === '/purchases' ? { pathname: '/purchases' } : prior;
  const redirect = role
    ? <Navigate to={homePaths[role]} state={current ? { returnTo: current } : undefined} replace />
    : <Navigate to="/login" state={current ? { returnTo: current } : undefined} replace />;

  return (
    <Routes>
      <Route path="/login" element={role
        ? <Navigate to={role === 'player' && prior ? prior : homePaths[role]} state={role === 'admin' && prior ? { returnTo: prior } : undefined} replace />
        : <SignInPage />} />
      <Route path="/" element={role === 'player' ? <StorefrontPage /> : redirect} />
      <Route path="/offers/:offerId" element={role === 'player' ? <OfferStocksRoute /> : redirect} />
      <Route path="/checkout/:reservationId" element={role === 'player' ? <CheckoutRoute /> : redirect} />
      <Route path="/purchases" element={role === 'player' && state.status === 'signedIn'
        ? <VerifySessionOnReturn key={state.session.userId}><PurchasesPage /></VerifySessionOnReturn> : redirect} />
      <Route path="/gifts/claim" element={role === 'player' && state.status === 'signedIn'
        ? <VerifySessionOnReturn key={`${state.session.userId}:${location.hash}`}><GiftClaimPage /></VerifySessionOnReturn> : redirect} />
      <Route path="/admin" element={role === 'admin' && state.status === 'signedIn'
        ? <VerifySessionOnReturn key={state.session.userId}><BackOfficePage /></VerifySessionOnReturn> : redirect} />
      <Route path="*" element={redirect} />
    </Routes>
  );
};

function readReturnTarget(value: unknown): { pathname: string; hash?: string } | undefined {
  if (!value || typeof value !== 'object' || !('returnTo' in value)) return;
  const target = value.returnTo;
  if (!target || typeof target !== 'object' || !('pathname' in target)) return;
  if (target.pathname === '/purchases') return { pathname: '/purchases' };
  if (target.pathname === '/gifts/claim' && 'hash' in target && typeof target.hash === 'string') {
    return { pathname: '/gifts/claim', hash: target.hash };
  }
}

export const App = () => (
  <SessionProvider>
    <SessionRoutes />
  </SessionProvider>
);
