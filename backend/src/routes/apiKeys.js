// API key routes: auth -> permission -> validate -> one service call -> respond.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import * as apiKeyService from '../services/apiKeyService.js';

export const createSchema = z.object({ name: z.string().trim().min(1).max(80) });

/** @param {import('../config.js').Config} config */
export function createApiKeysRouter(config) {
  const router = Router();
  router.use(authenticate(config));

  router.post(
    '/',
    requirePermission('apikeys:manage'),
    validate('body', createSchema),
    async (req, res) => {
      const body = /** @type {z.infer<typeof createSchema>} */ (getValidated(req, 'body'));
      res
        .status(201)
        .json(ok(await apiKeyService.createKey(getPrincipal(req).merchantId, body.name)));
    },
  );

  router.get('/', requirePermission('apikeys:read'), async (req, res) => {
    res.json(ok(await apiKeyService.listKeys(getPrincipal(req).merchantId)));
  });

  router.delete('/:id', requirePermission('apikeys:manage'), async (req, res) => {
    await apiKeyService.revokeKey(getPrincipal(req).merchantId, String(req.params.id));
    res.json(ok({ revoked: true }));
  });

  return router;
}
