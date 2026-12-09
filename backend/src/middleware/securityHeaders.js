// Security headers and the explicit CORS allow-list; the API serves JSON only, so the CSP forbids everything.

/** @param {import('../config.js').Config} config @returns {import('express').RequestHandler} */
export function securityHeaders(config) {
  return (_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin',
      // API responses carry tokens and money data; nothing should be cached by browsers or shared proxies.
      'Cache-Control': 'no-store',
    });
    if (config.NODE_ENV === 'production')
      res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const ALLOWED_HEADERS = 'Authorization, Content-Type, Idempotency-Key';

/**
 * Exact-match origin allow-list (CORS_ORIGINS, comma separated). No wildcard, ever, because requests carry credentials.
 * @param {import('../config.js').Config} config @returns {import('express').RequestHandler}
 */
export function cors(config) {
  const allowed = new Set(
    config.CORS_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
  return (req, res, next) => {
    const origin = req.header('origin');
    if (!origin) return next();
    res.vary('Origin');
    const ok = allowed.has(origin);
    if (ok) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Credentials', 'true');
    }
    if (req.method === 'OPTIONS' && req.header('access-control-request-method')) {
      if (!ok) {
        res.status(403).end();
        return;
      }
      res.set({
        'Access-Control-Allow-Methods': ALLOWED_METHODS,
        'Access-Control-Allow-Headers': ALLOWED_HEADERS,
        'Access-Control-Max-Age': '600',
      });
      res.status(204).end();
      return;
    }
    next();
  };
}
