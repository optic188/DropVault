import { useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { SerialState, StockSerial } from '@/api/offers';
import { Button } from '@/components/ui/Button';

interface SerialPickerProps {
  serials: StockSerial[];
  selected: number[];
  onToggle: (serialNumber: number) => void;
}

const columns = 4;
const stateLabels: Record<SerialState, string> = {
  free: 'Free',
  reserved_by_me: 'Reserved by me',
  reserved_by_other: 'Reserved by another player',
  sold: 'Sold',
};

export const SerialPicker = ({ serials, selected, onToggle }: SerialPickerProps) => {
  const instructionsId = useId();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const [focusedSerial, setFocusedSerial] = useState<number>();
  const focusIndex = Math.max(0, serials.findIndex(serial => serial.serialNumber === focusedSerial));

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let target = index;
    if (event.key === 'ArrowLeft' && index % columns > 0) target = index - 1;
    if (event.key === 'ArrowRight' && index % columns < columns - 1 && index + 1 < serials.length) target = index + 1;
    if (event.key === 'ArrowUp' && index >= columns) target = index - columns;
    if (event.key === 'ArrowDown' && index + columns < serials.length) target = index + columns;
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      buttons.current[target]?.focus();
    }
  }

  if (serials.length === 0) return <p>No serial numbers are available.</p>;

  return (
    <div className="space-y-3">
      <p id={instructionsId} className="text-sm">Use arrow keys to move and Enter or Space to select a free number.</p>
      <div role="grid" aria-label="Serial numbers" aria-describedby={instructionsId} aria-multiselectable="true" className="space-y-2">
        {Array.from({ length: Math.ceil(serials.length / columns) }, (_, row) => (
          <div role="row" className="grid grid-cols-4 gap-2" key={row}>
            {serials.slice(row * columns, (row + 1) * columns).map((serial, column) => {
              const index = row * columns + column;
              const isSelected = selected.includes(serial.serialNumber);
              const unavailable = serial.state !== 'free';
              return (
                <div role="gridcell" aria-selected={isSelected} key={serial.serialNumber} className="min-w-0">
                  <Button
                    ref={element => { buttons.current[index] = element; }}
                    variant={isSelected ? 'primary' : 'secondary'}
                    className={`h-full min-h-20 w-full !px-0 py-2 ${unavailable ? 'opacity-65' : ''}`}
                    tabIndex={index === focusIndex ? 0 : -1}
                    aria-pressed={isSelected}
                    aria-disabled={unavailable || undefined}
                    onFocus={() => setFocusedSerial(serial.serialNumber)}
                    onKeyDown={event => navigate(event, index)}
                    onClick={() => { if (!unavailable) onToggle(serial.serialNumber); }}
                  >
                    <span className="flex w-full min-w-0 flex-col items-center whitespace-normal text-center text-xs font-normal sm:text-sm sm:font-medium">
                      <span className="break-all font-semibold">{serial.serialNumber}</span>
                      <span className="w-full [overflow-wrap:anywhere]">{stateLabels[serial.state]}</span>
                    </span>
                  </Button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
};
