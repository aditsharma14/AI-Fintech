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

/** @param {import('../config.js').Config} config @param {{ mailer: import('../lib/mailer.js').Mailer }} deps */
export function createTeamRouter(config, deps) {
  const router = Router();
  router.use(authenticate(config), requirePermission('team:manage'));
  const actor = (/** @type {import('express').Request} */ req) => actorOf(getPrincipal(req));
  const id = (/** @type {import('express').Request} */ req) =>
    /** @type {z.infer<typeof idParams>} */ (getValidated(req, 'params')).id;

  router.get('/', async (req, res) => {
    res.json(ok(await teamService.listTeam(getPrincipal(req).merchantId)));
  });

  router.post(
    '/invites',
    idempotent({ secret: true }),
    validate('body', inviteSchema),
    async (req, res) => {
      const body = /** @type {z.infer<typeof inviteSchema>} */ (getValidated(req, 'body'));
      const { businessName, ...invite } = await teamService.createInvite(actor(req), body);
      // Console mail only: there is no mail provider (ADR D87). The owner also gets the token once, to hand over by hand.
      await deps.mailer.send({
        to: invite.email,
        subject: `You are invited to ${businessName} on AEGIS Lite`,
        text: `Join ${businessName} as ${invite.role}: ${config.APP_URL}/accept-invite?token=${invite.token}\nThe link works once and expires ${invite.expiresAt.toISOString()}.`,
      });
      res.status(201).json(ok(invite));
    },
  );

  router.delete('/invites/:id', idempotent(), validate('params', idParams), async (req, res) => {
    res.json(ok(await teamService.revokeInvite(actor(req), id(req))));
  });

  router.patch(
    '/members/:id',
    idempotent(),
    validate('params', idParams),
    validate('body', roleSchema),
    async (req, res) => {
      const { role } = /** @type {z.infer<typeof roleSchema>} */ (getValidated(req, 'body'));
      res.json(
        ok(
          await teamService.changeRole(actor(req), id(req), role, config.ACCESS_TOKEN_TTL_SECONDS),
        ),
      );
    },
  );

  router.delete('/members/:id', idempotent(), validate('params', idParams), async (req, res) => {
    res.json(
      ok(await teamService.removeMember(actor(req), id(req), config.ACCESS_TOKEN_TTL_SECONDS)),
    );
  });
  return router;
}
