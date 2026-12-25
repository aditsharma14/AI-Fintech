// Auth routes: validate -> one service call -> respond. Refresh token travels as an httpOnly cookie.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { getValidated } from '../lib/requestContext.js';
import { rateLimit, hashPart } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import * as authService from '../services/authService.js';
import * as inviteService from '../services/inviteService.js';
import * as passwordService from '../services/passwordService.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { forbidden } from '../lib/errors.js';
import { getPrincipal } from '../lib/requestContext.js';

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
// Any length is accepted here: a truncated link is "not valid" like an unknown one, not a message about the token's size.
const token = z.string().min(1).max(200);
export const inviteTokenSchema = z.strictObject({ token });
export const forgotSchema = z.strictObject({ email: credentials.email });
export const resetSchema = z.strictObject({ token, password: credentials.password });
export const changeSchema = z
  .strictObject({ currentPassword: z.string().min(1).max(72), newPassword: credentials.password })
  .refine(
    (v) => v.currentPassword !== v.newPassword,
    'The new password must differ from the current one',
  );
export const acceptSchema = z.strictObject({ token, password: credentials.password });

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

/**
 * The invitee's two public endpoints: look an invitation up, accept it.
 * @param {import('express').Router} router
 * @param {import('../config.js').Config} config
 */
function mountInviteRoutes(router, config) {
  const loginWindow = config.RL_LOGIN_WINDOW_SECONDS;
  const inviteLimit = rateLimit({
    name: 'invite:ip',
    limit: config.RL_PASSWORD_IP_LIMIT,
    windowSeconds: loginWindow,
    keyOf: (req) => String(req.ip),
  });
  router.post(
    '/invites/lookup',
    inviteLimit,
    validate('body', inviteTokenSchema),
    async (req, res) => {
      const { token: t } = /** @type {z.infer<typeof inviteTokenSchema>} */ (
        getValidated(req, 'body')
      );
      res.json(ok(await inviteService.lookupInvite(t)));
    },
  );
  router.post('/invites/accept', inviteLimit, validate('body', acceptSchema), async (req, res) => {
    const body = /** @type {z.infer<typeof acceptSchema>} */ (getValidated(req, 'body'));
    const { refreshToken, ...data } = await inviteService.acceptInvite(config, body);
    setRefreshCookie(config, res, refreshToken);
    res.status(201).json(ok(data));
  });
}

/**
 * Password change (signed in) and the public forgot and reset endpoints.
 * @param {import('express').Router} router
 * @param {import('../config.js').Config} config
 * @param {{ mailer: import('../lib/mailer.js').Mailer }} deps
 */
function mountPasswordRoutes(router, config, deps) {
  const window = config.RL_LOGIN_WINDOW_SECONDS;
  const perIp = rateLimit({
    name: 'password:ip',
    limit: config.RL_PASSWORD_IP_LIMIT,
    windowSeconds: window,
    keyOf: (req) => String(req.ip),
  });
  const perEmail = rateLimit({
    name: 'password:email',
    limit: config.RL_PASSWORD_IP_LIMIT,
    windowSeconds: window,
    keyOf: (req) => hashPart(String(req.body?.email ?? '').toLowerCase()),
  });

  router.post(
    '/password/change',
    authenticate(config),
    requirePermission('payments:read'),
    idempotent({ secret: true }),
    validate('body', changeSchema),
    async (req, res) => {
      const p = getPrincipal(req);
      if (p.kind !== 'user' || !p.userId)
        throw forbidden('Only a signed-in person can change a password');
      const body = /** @type {z.infer<typeof changeSchema>} */ (getValidated(req, 'body'));
      const { refreshToken, ...data } = await passwordService.changePassword(
        config,
        p.userId,
        body,
      );
      setRefreshCookie(config, res, refreshToken);
      res.json(ok(data));
    },
  );

  // Known and unknown addresses get the same status and body; only a known one is mailed.
  router.post(
    '/password/forgot',
    perIp,
    perEmail,
    validate('body', forgotSchema),
    async (req, res) => {
      const { email } = /** @type {z.infer<typeof forgotSchema>} */ (getValidated(req, 'body'));
      const started = await passwordService.requestReset(email);
      if (started)
        await deps.mailer.send({
          to: started.email,
          subject: 'Reset your AEGIS Lite password',
          text: `Choose a new password: ${config.APP_URL}/reset-password?token=${started.token}\nThe link works once and expires in 30 minutes. If you did not ask for this, ignore this message.`,
        });
      res.status(202).json(ok({ requested: true }));
    },
  );

  router.post('/password/reset', perIp, validate('body', resetSchema), async (req, res) => {
    const body = /** @type {z.infer<typeof resetSchema>} */ (getValidated(req, 'body'));
    res.json(ok(await passwordService.resetPassword(config, body)));
  });
}

/** @param {import('../config.js').Config} config @param {{ mailer: import('../lib/mailer.js').Mailer }} deps */
export function createAuthRouter(config, deps) {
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

  mountInviteRoutes(router, config);
  mountPasswordRoutes(router, config, deps);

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
