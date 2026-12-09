import type { ComponentProps } from 'react';

// Native button variant from the shadcn/ui Radix registry, adapted for DropVault.
interface ButtonProps extends ComponentProps<'button'> {
  type: 'button' | 'submit' | 'reset';
}

export const Button = ({ className = '', type, ...props }: ButtonProps) => (
  <button
    data-slot="button"
    type={type}
    className={`inline-flex shrink-0 items-center justify-center whitespace-nowrap disabled:pointer-events-none ${className}`}
    {...props}
  />
);
