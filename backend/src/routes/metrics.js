// GET /metrics in Prometheus text format; guarded by a bearer token when METRICS_TOKEN is set.
import { Router } from 'express';
import { safeEqual } from '../lib/crypto.js';
import { unauthorized } from '../lib/errors.js';
import { renderMetrics } from '../lib/metrics.js';
import { collectMetrics } from '../services/metricsService.js';

/** @param {import('../config.js').Config} config */
export function createMetricsRouter(config) {
  const router = Router();
  router.get('/metrics', async (req, res) => {
    if (config.METRICS_TOKEN) {
      const supplied = (req.header('authorization') ?? '').replace(/^Bearer /, '');
      if (!safeEqual(supplied, config.METRICS_TOKEN)) throw unauthorized('Invalid metrics token');
    }
    res.type('text/plain; version=0.0.4').send(renderMetrics(await collectMetrics()));
  });
  return router;
}
