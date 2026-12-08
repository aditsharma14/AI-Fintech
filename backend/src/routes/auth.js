// Auth routes: validate -> one service call -> respond. Refresh token travels as an httpOnly cookie.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { getValidated } from '../lib/requestContext.js';
import { validate } from '../middleware/validate.js';
import * as authService from '../services/authService.js';

const COOKIE = 'aegis_rt';

const credentials = {
  email: z.string().email().max(254),
  password: z.string().min(8).max(72), // bcrypt ignores bytes past 72
};
const registerSchema = z.object({
  merchantName: z.string().trim().min(1).max(100),
  ...credentials,
});
const loginSchema = z.object(credentials);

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

  router.post('/register', validate('body', registerSchema), async (req, res) => {
    const body = /** @type {z.infer<typeof registerSchema>} */ (getValidated(req, 'body'));
    const { refreshToken, ...data } = await authService.register(config, body);
    setRefreshCookie(config, res, refreshToken);
    res.status(201).json(ok(data));
  });

  router.post('/login', validate('body', loginSchema), async (req, res) => {
    const body = /** @type {z.infer<typeof loginSchema>} */ (getValidated(req, 'body'));
    const { refreshToken, ...data } = await authService.login(config, body);
    setRefreshCookie(config, res, refreshToken);
    res.json(ok(data));
  });

  router.post('/refresh', async (req, res) => {
    const { refreshToken, ...data } = await authService.refresh(config, req.cookies?.[COOKIE]);
    setRefreshCookie(config, res, refreshToken);
    res.json(ok(data));
  });

  router.post('/logout', async (req, res) => {
    await authService.logout(req.cookies?.[COOKIE]);
    res.clearCookie(COOKIE, { path: '/api/v1/auth' });
    res.json(ok({ loggedOut: true }));
  });

  return router;
}
