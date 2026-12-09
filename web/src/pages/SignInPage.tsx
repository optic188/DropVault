import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError } from '@/api/client';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/TextField';
import { useSession } from '@/session/context';

export const SignInPage = () => {
  const { signIn } = useSession();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const errorId = useId();
  const errorCode = failure instanceof ApiError ? failure.code : undefined;
  const invalidCredentials = errorCode === 'INVALID_CREDENTIALS';

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;

    const fields = new FormData(event.currentTarget);
    setFailure(null);
    setIsSubmitting(true);

    try {
      await signIn({
        email: String(fields.get('email') ?? '').trim(),
        password: String(fields.get('password') ?? ''),
      });
    } catch (error) {
      setFailure(error);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <main className="mx-auto max-w-md px-4 py-12 sm:py-20">
      <div className="rounded-lg border border-border bg-surface p-6 sm:p-8">
        <p className="text-sm font-semibold text-primary">DropVault</p>
        <h1 className="mt-1 text-2xl font-semibold">Sign in</h1>
        <form className="mt-6" onSubmit={submit} aria-busy={isSubmitting}>
          <fieldset className="grid gap-4">
            <TextField
              label="Email"
              name="email"
              type="email"
              autoComplete="username"
              required
              readOnly={isSubmitting}
              aria-invalid={invalidCredentials || undefined}
              aria-describedby={invalidCredentials ? errorId : undefined}
            />
            <TextField
              label="Password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              readOnly={isSubmitting}
              aria-invalid={invalidCredentials || undefined}
              aria-describedby={invalidCredentials ? errorId : undefined}
            />
            {failure !== null && (
              <p id={errorId} role="alert" className="text-sm text-error">
                {describeFailure(errorCode)}
              </p>
            )}
            <Button type="submit" aria-disabled={isSubmitting} className="aria-disabled:opacity-65">
              {isSubmitting ? 'Signing in…' : 'Sign in'}
            </Button>
          </fieldset>
        </form>
      </div>
    </main>
  );
};

function describeFailure(code: string | undefined): string {
  switch (code) {
    case 'INVALID_CREDENTIALS':
      return 'Email or password is incorrect.';
    case 'VALIDATION_ERROR':
      return 'Enter a valid email address and password.';
    default:
      return 'Could not sign in. Try again.';
  }
}
