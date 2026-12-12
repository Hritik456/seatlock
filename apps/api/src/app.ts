import type { Config, Pool, Redis } from '@seatlock/core';
import cookieParser from 'cookie-parser';
import express from 'express';
import type { Express } from 'express';
import { errorHandler, notFound } from './middleware/errors.js';
import { requestId } from './middleware/request-id.js';
import { authRoutes } from './routes/auth.js';
import { bookingRoutes } from './routes/bookings.js';
import { eventRoutes } from './routes/events.js';
import { holdRoutes } from './routes/holds.js';
import { naiveRoutes } from './routes/naive.js';

export interface AppDeps {
  config: Config;
  pool: Pool;
  redis: Redis;
  /** Present only when ENABLE_NAIVE=1. */
  naivePool?: Pool;
}

export function createApp({ config, pool, redis, naivePool }: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestId);
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  app.use(express.json({ limit: '10kb' }));
  app.use(cookieParser());

  app.use(authRoutes(config, pool));
  app.use(eventRoutes(pool));
  app.use(holdRoutes(config, pool, redis));
  app.use(bookingRoutes(config, pool));
  if (config.ENABLE_NAIVE && naivePool) app.use(naiveRoutes(config, naivePool));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
