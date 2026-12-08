// Health route: liveness probe for compose and load balancers.
import { Router } from 'express';
import { ok } from '../lib/envelope.js';

export const healthRouter = Router();

healthRouter.get('/health', (_req, res) => {
  res.json(ok({ status: 'ok' }));
});
