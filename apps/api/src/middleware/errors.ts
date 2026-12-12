import { HttpError } from '@seatlock/core';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';

export const notFound: RequestHandler = () => {
  throw new HttpError(404, 'NOT_FOUND', 'Not found');
};

function toHttpError(err: unknown): HttpError | null {
  if (err instanceof HttpError) return err;
  if (err instanceof ZodError) {
    const message = err.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
    return new HttpError(400, 'INVALID_REQUEST', message);
  }
  // express.json() errors: malformed JSON, body too large, and so on.
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new HttpError(status, 'INVALID_REQUEST', 'The request could not be read');
  }
  return null;
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  const known = toHttpError(err);
  if (!known) {
    // Log chosen fields only. A MySQL error object also carries the full SQL, which can contain an email.
    const e = err as (Error & { code?: string }) | null;
    console.error(
      JSON.stringify({
        level: 'error',
        request_id: res.locals.requestId,
        method: req.method,
        path: req.path,
        error: e?.name,
        code: e?.code,
        stack: e?.stack?.split('\n').filter((line) => line.startsWith('    at ')).join('\n'),
      }),
    );
  }
  if (res.headersSent) return next(err);
  const e = known ?? new HttpError(500, 'INTERNAL', 'Something went wrong');
  if (e.retryAfter !== undefined) res.set('Retry-After', String(e.retryAfter));
  res.status(e.status).json({
    error: { code: e.code, message: e.message, request_id: res.locals.requestId },
    ...e.extra,
  });
};
