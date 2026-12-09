import { useId } from 'react';
import type { ComponentProps } from 'react';
import { Input } from '@/components/shadcn/Input';

interface TextFieldProps extends ComponentProps<typeof Input> {
  label: string;
}

export const TextField = ({ label, id, className = '', ...props }: TextFieldProps) => {
  const generatedId = useId();
  const inputId = id ?? generatedId;

  return (
    <div className="grid gap-1.5">
      <label className="text-sm font-medium" htmlFor={inputId}>{label}</label>
      <Input
        id={inputId}
        className={`min-h-11 rounded-md border border-border bg-surface px-3 text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-65 aria-invalid:border-error ${className}`}
        {...props}
      />
    </div>
  );
};
