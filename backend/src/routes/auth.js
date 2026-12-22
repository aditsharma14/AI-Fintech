// Auth routes: validate -> one service call -> respond. Refresh token travels as an httpOnly cookie.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { getValidated } from '../lib/requestContext.js';
import { rateLimit, hashPart } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import * as authService from '../services/authService.js';

const COOKIE = 'aegis_rt';

const credentials = {
  email: z.string().email().max(254),
  password: z.string().min(8).max(72), // bcrypt ignores bytes past 72
};
export const registerSchema = z.object({
  merchantName: z.string().trim().min(1).max(100),
  ...credentials,
});
export const loginSchema = z.object(credentials);

/** @param {import('../config.js').Config} config @param {import('express').Response} res @param {string} token */
function setRefreshCookie(config, res, token) {
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.NODE_ENV === 'production',
    path: '/api/v1/auth',
    maxAge: config.REFRESH_TOKEN_TTL_SECONDS * 1000,
  });
}

/** @param {import('../config.js').Config} config */
export function createAuthRouter(config) {
  const router = Router();

  const registerLimit = rateLimit({
    name: 'register:ip',
    limit: config.RL_REGISTER_IP_LIMIT,
    windowSeconds: config.RL_REGISTER_WINDOW_SECONDS,
    keyOf: (req) => String(req.ip),
  });
  const loginWindow = config.RL_LOGIN_WINDOW_SECONDS;
  const loginLimits = [
    rateLimit({
      name: 'login:ip',
      limit: config.RL_LOGIN_IP_LIMIT,
      windowSeconds: loginWindow,
      keyOf: (req) => String(req.ip),
    }),
    rateLimit({
      name: 'login:email-ip',
      limit: config.RL_LOGIN_EMAIL_IP_LIMIT,
      windowSeconds: loginWindow,
      keyOf: (req) => `${hashPart(String(req.body?.email ?? '').toLowerCase())}:${req.ip}`,
    }),
  ];

  router.post('/register', registerLimit, validate('body', registerSchema), async (req, res) => {
    const body = /** @type {z.infer<typeof registerSchema>} */ (getValidated(req, 'body'));
    const { refreshToken, ...data } = await authService.register(config, body);
    setRefreshCookie(config, res, refreshToken);
    res.status(201).json(ok(data));
  });

  router.post('/login', ...loginLimits, validate('body', loginSchema), async (req, res) => {
    const body = /** @type {z.infer<typeof loginSchema>} */ (getValidated(req, 'body'));
    const { refreshToken, ...data } = await authService.login(config, body);
    setRefreshCookie(config, res, refreshToken);
    res.json(ok(data));
  });

  const sessionLimit = rateLimit({
    name: 'session:ip',
    limit: config.RL_SESSION_IP_LIMIT,
    windowSeconds: config.RL_LOGIN_WINDOW_SECONDS,
    keyOf: (req) => String(req.ip),
  });

  router.post('/refresh', sessionLimit, async (req, res) => {
    const { refreshToken, ...data } = await authService.refresh(config, req.cookies?.[COOKIE]);
    setRefreshCookie(config, res, refreshToken);
    res.json(ok(data));
  });

  router.post('/logout', sessionLimit, async (req, res) => {
    await authService.logout(config, req.cookies?.[COOKIE]);
    res.clearCookie(COOKIE, { path: '/api/v1/auth' });
    res.json(ok({ loggedOut: true }));
  });

  return router;
}
