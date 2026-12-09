import type { ComponentProps } from 'react';

// Input from the shadcn/ui Radix registry, adapted for DropVault.
interface InputProps extends ComponentProps<'input'> {
  type: NonNullable<ComponentProps<'input'>['type']>;
}

export const Input = ({ className = '', type, ...props }: InputProps) => (
  <input
    data-slot="input"
    type={type}
    className={`w-full min-w-0 disabled:cursor-not-allowed ${className}`}
    {...props}
  />
);
