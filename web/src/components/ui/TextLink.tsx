import type { ReactNode } from 'react';
import { Link } from 'react-router';

interface TextLinkProps {
  to: string;
  children: ReactNode;
}

export const TextLink = ({ to, children }: TextLinkProps) => (
  <Link
    to={to}
    className="break-words rounded-sm font-medium text-primary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
  >
    {children}
  </Link>
);
