// Health routes: /health is liveness (process is up); /ready is readiness (Mongo answers within a short deadline).
import { Router } from 'express';
import mongoose from 'mongoose';
import { ok, fail } from '../lib/envelope.js';

export const healthRouter = Router();

healthRouter.get('/health', (_req, res) => {
  res.json(ok({ status: 'ok' }));
});

healthRouter.get('/ready', async (_req, res) => {
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('not connected');
    await db.command({ ping: 1 }, { timeoutMS: 2000 });
    res.json(ok({ status: 'ready', mongo: 'ok' }));
  } catch {
    res.set('Retry-After', '5');
    res.status(503).json(fail('NOT_READY', 'Database is not reachable'));
  }
});
