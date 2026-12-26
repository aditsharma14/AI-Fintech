// Team routes (owner only): list, invite, revoke an invitation, change a role, remove a member.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { actorOf, getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as teamService from '../services/teamService.js';

const oid = z.string().regex(/^[0-9a-f]{24}$/);
export const inviteSchema = z.strictObject({
  email: z.string().trim().email().max(254),
  role: z.enum(['developer', 'viewer']),
});
export const roleSchema = z.strictObject({ role: z.enum(['owner', 'developer', 'viewer']) });
export const idParams = z.strictObject({ id: oid });

/** @typedef {import('express').Request} Req @typedef {import('express').Response} Res */

/** @param {Req} req */
const actor = (req) => actorOf(getPrincipal(req));
/** @param {Req} req */
const id = (req) => /** @type {z.infer<typeof idParams>} */ (getValidated(req, 'params')).id;

/** @param {Req} req @param {Res} res */
const listMembers = async (req, res) => {
  res.json(ok(await teamService.listTeam(getPrincipal(req).merchantId)));
};

/** @param {Req} req @param {Res} res */
const revokeInvite = async (req, res) => {
  res.json(ok(await teamService.revokeInvite(actor(req), id(req))));
};

/**
 * Creates the invitation, then mails the link (console mail only: there is no mail provider, ADR D87). The owner also gets
 * the token once, to hand over by hand.
 * @param {import('../config.js').Config} config @param {{ mailer: import('../lib/mailer.js').Mailer }} deps
 */
const invite = (config, deps) => async (/** @type {Req} */ req, /** @type {Res} */ res) => {
  const body = /** @type {z.infer<typeof inviteSchema>} */ (getValidated(req, 'body'));
  const { businessName, ...made } = await teamService.createInvite(actor(req), body);
  await deps.mailer.send({
    to: made.email,
    subject: `You are invited to ${businessName} on AEGIS Lite`,
    text: `Join ${businessName} as ${made.role}: ${config.APP_URL}/accept-invite?token=${made.token}\nThe link works once and expires ${made.expiresAt.toISOString()}.`,
  });
  res.status(201).json(ok(made));
};

/** @param {import('../config.js').Config} config */
const changeRole = (config) => async (/** @type {Req} */ req, /** @type {Res} */ res) => {
  const { role } = /** @type {z.infer<typeof roleSchema>} */ (getValidated(req, 'body'));
  const ttl = config.ACCESS_TOKEN_TTL_SECONDS;
  res.json(ok(await teamService.changeRole(actor(req), id(req), role, ttl)));
};

/** @param {import('../config.js').Config} config */
const removeMember = (config) => async (/** @type {Req} */ req, /** @type {Res} */ res) => {
  res.json(
    ok(await teamService.removeMember(actor(req), id(req), config.ACCESS_TOKEN_TTL_SECONDS)),
  );
};

/** @param {import('../config.js').Config} config @param {{ mailer: import('../lib/mailer.js').Mailer }} deps */
export function createTeamRouter(config, deps) {
  const router = Router();
  router.use(authenticate(config), requirePermission('team:manage'));
  const byId = validate('params', idParams);
  router.get('/', listMembers);
  router.post(
    '/invites',
    idempotent({ secret: true }),
    validate('body', inviteSchema),
    invite(config, deps),
  );
  router.delete('/invites/:id', idempotent(), byId, revokeInvite);
  router.patch(
    '/members/:id',
    idempotent(),
    byId,
    validate('body', roleSchema),
    changeRole(config),
  );
  router.delete('/members/:id', idempotent(), byId, removeMember(config));
  return router;
}
