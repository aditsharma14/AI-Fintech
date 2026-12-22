// API key routes: auth -> permission -> validate -> one service call -> respond.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { KEY_SCOPES } from '../lib/permissions.js';
import { actorOf, getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as apiKeyService from '../services/apiKeyService.js';

export const createSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  // A subset of what a key may be limited to; omitted means the developer default (never key management).
  scopes: z
    .array(z.enum(/** @type {[string, ...string[]]} */ (KEY_SCOPES)))
    .min(1)
    .max(KEY_SCOPES.length)
    .optional(),
});

export const rotateSchema = z
  .object({
    // How long the old key keeps working next to the new one; 0 retires it at once.
    overlapSeconds: z.number().int().min(0).max(apiKeyService.MAX_OVERLAP_SECONDS).optional(),
  })
  .strict();

/** @param {import('../config.js').Config} config */
export function createApiKeysRouter(config) {
  const router = Router();
  router.use(authenticate(config));

  router.post(
    '/',
    requirePermission('apikeys:manage'),
    idempotent({ secret: true }),
    validate('body', createSchema),
    async (req, res) => {
      const body = /** @type {z.infer<typeof createSchema>} */ (getValidated(req, 'body'));
      res.status(201).json(ok(await apiKeyService.createKey(actorOf(getPrincipal(req)), body)));
    },
  );

  router.get('/', requirePermission('apikeys:read'), async (req, res) => {
    res.json(ok(await apiKeyService.listKeys(getPrincipal(req).merchantId)));
  });

  router.post(
    '/:id/rotate',
    requirePermission('apikeys:manage'),
    idempotent({ secret: true }),
    validate('body', rotateSchema),
    async (req, res) => {
      const body = /** @type {z.infer<typeof rotateSchema>} */ (getValidated(req, 'body'));
      const key = await apiKeyService.rotateKey(
        actorOf(getPrincipal(req)),
        String(req.params.id),
        body,
      );
      res.status(201).json(ok(key));
    },
  );

  router.delete('/:id', requirePermission('apikeys:manage'), idempotent(), async (req, res) => {
    await apiKeyService.revokeKey(actorOf(getPrincipal(req)), String(req.params.id));
    res.json(ok({ revoked: true }));
  });

  return router;
}
