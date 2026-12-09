import type { ErrorRequestHandler } from 'express';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const handleApiError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  const apiError = error instanceof URIError && 'status' in error && error.status === 400
    ? new ApiError(400, 'VALIDATION_ERROR', 'Use a valid request path.')
    : error;
  if (apiError instanceof ApiError) {
    response.status(apiError.status).json({ error: { code: apiError.code, message: apiError.message } });
    return;
  }
  console.error('DropVault API request failed:', error);
  response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' } });
};
