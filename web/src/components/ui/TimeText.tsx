interface TimeTextProps {
  timestamp: string;
}

export const TimeText = ({ timestamp }: TimeTextProps) => {
  const date = timestamp.replace(/^\+/, '');
  // HTML calendar years are unsigned and greater than zero.
  if (date.startsWith('-') || /^0+-/.test(date)) return timestamp;

  return <time dateTime={date.replace(/(\.\d{3})\d+/, '$1')}>{timestamp}</time>;
};
