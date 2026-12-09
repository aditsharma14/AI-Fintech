// Per-gateway webhook rate limit, applied before signature checks so floods cannot reach HMAC or the database writes.
import { GATEWAYS } from '../lib/gateways.js';
import { rateLimit } from './rateLimit.js';

/** @param {import('../config.js').Config} config */
export const webhookLimit = (config) =>
  rateLimit({
    name: 'webhook:gateway',
    limit: config.RL_WEBHOOK_GATEWAY_LIMIT,
    windowSeconds: config.RL_WEBHOOK_WINDOW_SECONDS,
    // /api/v1/webhooks/:gateway; unknown names share one bucket so attackers cannot mint unlimited counter keys.
    keyOf: (req) => {
      const name = req.path.split('/').filter(Boolean)[0] ?? '';
      return GATEWAYS.includes(/** @type {never} */ (name)) ? name : 'unknown';
    },
  });
