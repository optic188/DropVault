import { useId } from 'react';
import type { ComponentProps } from 'react';

interface SelectFieldProps extends ComponentProps<'select'> {
  label: string;
}

export const SelectField = ({ label, id, className = '', ...props }: SelectFieldProps) => {
  const generatedId = useId();
  const selectId = id ?? generatedId;

  return (
    <div className="grid gap-1.5">
      <label className="text-sm font-medium" htmlFor={selectId}>{label}</label>
      <select
        id={selectId}
        className={`min-h-11 rounded-md border border-border bg-surface px-3 text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-65 ${className}`}
        {...props}
      />
    </div>
  );
};
