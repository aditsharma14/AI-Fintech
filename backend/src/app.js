// Express app factory; separate from server.js so tests can mount it without listening.
import express from 'express';
import cookieParser from 'cookie-parser';
import { loadConfig } from './config.js';
import { healthRouter } from './routes/health.js';
import { createAuthRouter } from './routes/auth.js';
import { createApiKeysRouter } from './routes/apiKeys.js';
import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './lib/errors.js';

/** @param {import('./config.js').Config} [config] */
export function createApp(config = loadConfig({ NODE_ENV: 'test' })) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v1', healthRouter);
  app.use('/api/v1/auth', createAuthRouter(config));
  app.use('/api/v1/api-keys', createApiKeysRouter(config));
  app.use((_req, _res, next) => next(notFound('Route not found')));
  app.use(errorHandler);
  return app;
}
