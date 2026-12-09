import type { ComponentProps } from 'react';
import { Button as ButtonPrimitive } from '@/components/shadcn/Button';

interface ButtonProps extends Omit<ComponentProps<typeof ButtonPrimitive>, 'type'> {
  type?: ComponentProps<typeof ButtonPrimitive>['type'];
  variant?: 'primary' | 'secondary';
}

const variants = {
  primary: 'bg-primary text-primary-foreground enabled:hover:bg-primary-hover',
  secondary: 'border border-border bg-surface text-foreground enabled:hover:bg-background',
};

export const Button = ({ className = '', type = 'button', variant = 'primary', ...props }: ButtonProps) => (
  <ButtonPrimitive
    type={type}
    className={`min-h-11 rounded-md px-4 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-65 ${variants[variant]} ${className}`}
    {...props}
  />
);
