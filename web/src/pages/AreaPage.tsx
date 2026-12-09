import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { TextLink } from '@/components/ui/TextLink';
import { useSession } from '@/session/context';

interface AreaPageProps {
  title: 'Storefront' | 'Offer stocks' | 'Checkout' | 'My purchases' | 'Claim gift' | 'Back office';
  children?: ReactNode;
  className?: string;
}

export const AreaPage = ({ title, children, className = 'max-w-3xl' }: AreaPageProps) => {
  const { state, signOut } = useSession();
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  const submitSignOut = async () => {
    setSignOutFailed(false);
    setIsSigningOut(true);

    try {
      await signOut();
    } catch {
      setSignOutFailed(true);
    } finally {
      setIsSigningOut(false);
    }
  };

  return (
    <main className={`mx-auto px-4 py-8 sm:px-6 ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4">
        <div>
          <p className="text-sm font-semibold text-primary">DropVault</p>
          <h1 className="mt-1 text-2xl font-semibold">{title}</h1>
        </div>
        <Button variant="secondary" disabled={isSigningOut} onClick={submitSignOut}>
          {isSigningOut ? 'Signing out…' : 'Sign out'}
        </Button>
      </header>
      {state.status === 'signedIn' && state.session.role === 'player' && (
        <nav aria-label="Player navigation" className="mt-4"><TextLink to="/purchases">My purchases</TextLink></nav>
      )}
      {signOutFailed && <p role="alert" className="mt-4 text-sm text-error">Could not sign out. Try again.</p>}
      {children}
    </main>
  );
};
