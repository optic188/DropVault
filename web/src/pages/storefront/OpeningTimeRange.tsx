import { useId } from 'react';
import { TextField } from '@/components/ui/TextField';

interface OpeningTimeRangeProps {
  error?: string;
}

export const OpeningTimeRange = ({ error }: OpeningTimeRangeProps) => {
  const errorId = useId();
  const invalid = Boolean(error) || undefined;
  const description = error ? errorId : undefined;

  return (
    <fieldset className="min-w-0 rounded-md border border-border px-3 pb-3">
      <legend className="px-1 text-sm font-medium">Opening time (UTC)</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField
          name="dropOpensAtFrom" label="From" type="datetime-local" step={0.001}
          aria-invalid={invalid} aria-describedby={description}
        />
        <TextField
          name="dropOpensAtTo" label="To" type="datetime-local" step={0.001}
          aria-invalid={invalid} aria-describedby={description}
        />
      </div>
      {error && <p id={errorId} role="alert" className="mt-2 text-sm text-error">{error}</p>}
    </fieldset>
  );
};
