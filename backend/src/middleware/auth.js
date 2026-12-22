// Authentication (JWT or API key) and permission checks; sets the principal that scopes every query.
import { forbidden, unauthorized } from '../lib/errors.js';
import { can } from '../lib/permissions.js';
import { getPrincipal, hasPrincipal, setPrincipal } from '../lib/requestContext.js';
import { tag } from '../lib/policy.js';
import { rateLimit } from './rateLimit.js';
import * as authService from '../services/authService.js';
import * as apiKeyService from '../services/apiKeyService.js';

/** @param {import('../config.js').Config} config @returns {import('express').RequestHandler} */
export function authenticate(config) {
  // Counted per merchant once the principal is known (rule 7: the id comes from the credential, never the request).
  const limit = rateLimit({
    name: 'api:merchant',
    limit: config.RL_API_MERCHANT_LIMIT,
    windowSeconds: config.RL_API_WINDOW_SECONDS,
    keyOf: (req) => getPrincipal(req).merchantId,
  });
  /** @type {import('../lib/policy.js').Handler} */
  const handler = async (req, res, next) => {
    // Already authenticated by another router on the same path: do not verify, look up and count the request twice.
    if (hasPrincipal(req)) return next();
    const apiKey = req.header('x-api-key');
    if (apiKey) {
      const key = await apiKeyService.authenticateKey(apiKey);
      if (!key) throw unauthorized('Invalid API key');
      // API keys act as developers (they cannot manage keys) and are further limited to their own scopes.
      setPrincipal(req, {
        merchantId: key.merchantId,
        userId: null,
        role: 'developer',
        kind: 'apikey',
        keyId: key.keyId,
        scopes: key.scopes,
      });
      await limit(req, res, next);
      return;
    }
    const header = req.header('authorization') ?? '';
    if (!header.startsWith('Bearer ')) throw unauthorized();
    const claims = authService.verifyAccessToken(config, header.slice(7));
    await authService.assertSessionActive(claims.familyId);
    const role = claims.role;
    if (role !== 'owner' && role !== 'developer' && role !== 'viewer') throw unauthorized();
    // merchantId comes only from the signed token, never from body or query (rule 7).
    setPrincipal(req, { merchantId: claims.merchantId, userId: claims.userId, role, kind: 'user' });
    await limit(req, res, next);
  };
  return tag(handler, { kind: 'auth' }, { kind: 'rateLimit', name: 'api:merchant' });
}

/** @param {string} permission @returns {import('express').RequestHandler} */
export function requirePermission(permission) {
  /** @type {import('../lib/policy.js').Handler} */
  const handler = (req, _res, next) => {
    const p = getPrincipal(req);
    const scoped = p.kind !== 'apikey' || (p.scopes ?? []).includes(permission);
    if (!scoped || !can(p.role, permission)) throw forbidden('Insufficient permissions');
    next();
  };
  return tag(handler, { kind: 'permission', permission });
}
