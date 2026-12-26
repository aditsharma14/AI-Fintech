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

/** @typedef {import('express').Request} Req @typedef {import('express').Response} Res */

/**
 * The validated body, typed by the schema that checked it.
 * @template {z.ZodType} S @param {Req} req @param {S} _schema @returns {z.infer<S>}
 */
const bodyOf = (req, _schema) => /** @type {z.infer<S>} */ (getValidated(req, 'body'));

/** Sets the refresh cookie and sends the rest of the answer. @param {import('../config.js').Config} config @param {number} status */
const sessionAnswer =
  (config, status) => (/** @type {Res} */ res, /** @type {{ refreshToken: string }} */ answer) => {
    const { refreshToken, ...data } = answer;
    setRefreshCookie(config, res, refreshToken);
    res.status(status).json(ok(data));
  };

/** A limit of this many calls per window, per client address. @param {string} name @param {number} limit @param {number} windowSeconds */
const perAddress = (name, limit, windowSeconds) =>
  rateLimit({ name, limit, windowSeconds, keyOf: (req) => String(req.ip) });

/** @param {import('../config.js').Config} config */
function mountSessionStarts(config) {
  const router = Router();
  const registerLimit = perAddress(
    'register:ip',
    config.RL_REGISTER_IP_LIMIT,
    config.RL_REGISTER_WINDOW_SECONDS,
  );
  const loginWindow = config.RL_LOGIN_WINDOW_SECONDS;
  const loginLimits = [
    perAddress('login:ip', config.RL_LOGIN_IP_LIMIT, loginWindow),
    rateLimit({
      name: 'login:email-ip',
      limit: config.RL_LOGIN_EMAIL_IP_LIMIT,
      windowSeconds: loginWindow,
      keyOf: (req) => `${hashPart(String(req.body?.email ?? '').toLowerCase())}:${req.ip}`,
    }),
  ];
  router.post('/register', registerLimit, validate('body', registerSchema), async (req, res) => {
    sessionAnswer(config, 201)(
      res,
      await authService.register(config, bodyOf(req, registerSchema)),
    );
  });
  router.post('/login', ...loginLimits, validate('body', loginSchema), async (req, res) => {
    sessionAnswer(config, 200)(res, await authService.login(config, bodyOf(req, loginSchema)));
  });
  return router;
}

/**
 * The invitee's two public endpoints: look an invitation up, accept it.
 * @param {import('express').Router} router
 * @param {import('../config.js').Config} config
 */
function mountInviteRoutes(router, config) {
  const inviteLimit = perAddress(
    'invite:ip',
    config.RL_PASSWORD_IP_LIMIT,
    config.RL_LOGIN_WINDOW_SECONDS,
  );
  router.post(
    '/invites/lookup',
    inviteLimit,
    validate('body', inviteTokenSchema),
    async (req, res) => {
      const { token: t } = bodyOf(req, inviteTokenSchema);
      res.json(ok(await inviteService.lookupInvite(t)));
    },
  );
  router.post('/invites/accept', inviteLimit, validate('body', acceptSchema), async (req, res) => {
    sessionAnswer(config, 201)(
      res,
      await inviteService.acceptInvite(config, bodyOf(req, acceptSchema)),
    );
  });
}

/** The signed-in person changes their own password. @param {import('../config.js').Config} config */
const changePassword = (config) => async (/** @type {Req} */ req, /** @type {Res} */ res) => {
  const p = getPrincipal(req);
  if (p.kind !== 'user' || !p.userId)
    throw forbidden('Only a signed-in person can change a password');
  const changed = await passwordService.changePassword(config, p.userId, bodyOf(req, changeSchema));
  sessionAnswer(config, 200)(res, changed);
};

/**
 * Known and unknown addresses get the same status and body; only a known one is mailed.
 * @param {import('../config.js').Config} config @param {{ mailer: import('../lib/mailer.js').Mailer }} deps
 */
const forgotPassword = (config, deps) => async (/** @type {Req} */ req, /** @type {Res} */ res) => {
  const { email } = bodyOf(req, forgotSchema);
  const started = await passwordService.requestReset(email);
  if (started)
    await deps.mailer.send({
      to: started.email,
      subject: 'Reset your AEGIS Lite password',
      text: `Choose a new password: ${config.APP_URL}/reset-password?token=${started.token}\nThe link works once and expires in 30 minutes. If you did not ask for this, ignore this message.`,
    });
  res.status(202).json(ok({ requested: true }));
};

/**
 * Password change (signed in) and the public forgot and reset endpoints.
 * @param {import('express').Router} router
 * @param {import('../config.js').Config} config
 * @param {{ mailer: import('../lib/mailer.js').Mailer }} deps
 */
function mountPasswordRoutes(router, config, deps) {
  const window = config.RL_LOGIN_WINDOW_SECONDS;
  const perIp = perAddress('password:ip', config.RL_PASSWORD_IP_LIMIT, window);
  const perEmail = rateLimit({
    name: 'password:email',
    limit: config.RL_PASSWORD_IP_LIMIT,
    windowSeconds: window,
    keyOf: (req) => hashPart(String(req.body?.email ?? '').toLowerCase()),
  });
  const signedIn = [
    authenticate(config),
    requirePermission('payments:read'),
    idempotent({ secret: true }),
  ];
  router.post(
    '/password/change',
    ...signedIn,
    validate('body', changeSchema),
    changePassword(config),
  );
  router.post(
    '/password/forgot',
    perIp,
    perEmail,
    validate('body', forgotSchema),
    forgotPassword(config, deps),
  );
  router.post('/password/reset', perIp, validate('body', resetSchema), async (req, res) => {
    res.json(ok(await passwordService.resetPassword(config, bodyOf(req, resetSchema))));
  });
}

/** Refresh and logout, both limited per address. @param {import('express').Router} router @param {import('../config.js').Config} config */
function mountSessionEnd(router, config) {
  const sessionLimit = perAddress(
    'session:ip',
    config.RL_SESSION_IP_LIMIT,
    config.RL_LOGIN_WINDOW_SECONDS,
  );
  router.post('/refresh', sessionLimit, async (req, res) => {
    sessionAnswer(config, 200)(res, await authService.refresh(config, req.cookies?.[COOKIE]));
  });
  router.post('/logout', sessionLimit, async (req, res) => {
    await authService.logout(config, req.cookies?.[COOKIE]);
    res.clearCookie(COOKIE, { path: '/api/v1/auth' });
    res.json(ok({ loggedOut: true }));
  });
}

/** @param {import('../config.js').Config} config @param {{ mailer: import('../lib/mailer.js').Mailer }} deps */
export function createAuthRouter(config, deps) {
  const router = mountSessionStarts(config);
  mountInviteRoutes(router, config);
  mountPasswordRoutes(router, config, deps);
  mountSessionEnd(router, config);
  return router;
}
