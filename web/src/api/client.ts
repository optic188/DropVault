interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: object;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export function readServerTime(response: Response): number | undefined {
  const value = response.headers.get('X-DropVault-Server-Time');
  if (!value) return;
  const utc = value.replace(/[+-]00:00$/, 'Z');
  const time = Date.parse(utc);
  return Number.isFinite(time) && new Date(time).toISOString() === utc ? time : undefined;
}

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function request(path: string, options: RequestOptions = {}): Promise<Response> {
  const { method = 'GET', body, signal, headers } = options;
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });

  if (response.ok) return response;

  const payload: unknown = await response.json().catch(() => undefined);
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const error = payload.error;
    if (error && typeof error === 'object'
      && 'code' in error && typeof error.code === 'string'
      && 'message' in error && typeof error.message === 'string') {
      throw new ApiError(error.code, error.message);
    }
  }

  throw new Error('The server could not complete the request.');
}
