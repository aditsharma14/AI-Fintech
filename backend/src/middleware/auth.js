// Authentication (JWT or API key) and permission checks; sets the principal that scopes every query.
import { forbidden, unauthorized } from '../lib/errors.js';
import { can } from '../lib/permissions.js';
import { getPrincipal, setPrincipal } from '../lib/requestContext.js';
import * as authService from '../services/authService.js';
import * as apiKeyService from '../services/apiKeyService.js';

/** @param {import('../config.js').Config} config @returns {import('express').RequestHandler} */
export function authenticate(config) {
  return async (req, _res, next) => {
    const apiKey = req.header('x-api-key');
    if (apiKey) {
      const merchantId = await apiKeyService.authenticateKey(apiKey);
      if (!merchantId) throw unauthorized('Invalid API key');
      // API keys act as developers: they can create payments but cannot manage keys.
      setPrincipal(req, { merchantId, userId: null, role: 'developer', kind: 'apikey' });
      return next();
    }
    const header = req.header('authorization') ?? '';
    if (!header.startsWith('Bearer ')) throw unauthorized();
    const claims = authService.verifyAccessToken(config, header.slice(7));
    const role = claims.role;
    if (role !== 'owner' && role !== 'developer' && role !== 'viewer') throw unauthorized();
    // merchantId comes only from the signed token, never from body or query (rule 7).
    setPrincipal(req, { merchantId: claims.merchantId, userId: claims.userId, role, kind: 'user' });
    next();
  };
}

/** @param {string} permission @returns {import('express').RequestHandler} */
export function requirePermission(permission) {
  return (req, _res, next) => {
    if (!can(getPrincipal(req).role, permission)) throw forbidden('Insufficient permissions');
    next();
  };
}
