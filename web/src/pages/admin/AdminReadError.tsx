import { Button } from '@/components/ui/Button';

interface AdminReadErrorProps {
  message: string;
  retry: () => void;
}

export const AdminReadError = ({ message, retry }: AdminReadErrorProps) => (
  <div className="space-y-2">
    <p role="alert" className="text-error">{message}</p>
    <Button variant="secondary" onClick={retry}>Try again</Button>
  </div>
);
