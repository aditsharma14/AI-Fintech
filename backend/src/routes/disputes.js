// Dispute read routes (read-only: disputes are opened and closed only by the gateway's webhooks).
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { paginationShape } from '../lib/pagination.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import * as disputeReadService from '../services/disputeReadService.js';

export const listSchema = z
  .object({ ...paginationShape, status: z.enum(['opened', 'won', 'lost']).optional() })
  .strict();
export const idSchema = z.object({ id: z.string().regex(/^[0-9a-f]{24}$/) }).strict();

/** @param {import('../config.js').Config} config */
export function createDisputesRouter(config) {
  const router = Router();
  router.use(authenticate(config), requirePermission('payments:read'));

  router.get('/', validate('query', listSchema), async (req, res) => {
    const q = /** @type {z.infer<typeof listSchema>} */ (getValidated(req, 'query'));
    const { items, nextCursor, totalHeld } = await disputeReadService.listDisputes(
      getPrincipal(req).merchantId,
      q,
    );
    res.json(ok(items, { nextCursor, limit: q.limit, totalHeld }));
  });

  router.get('/:id', validate('params', idSchema), async (req, res) => {
    const { id } = /** @type {z.infer<typeof idSchema>} */ (getValidated(req, 'params'));
    res.json(ok(await disputeReadService.getDispute(getPrincipal(req).merchantId, id)));
  });
  return router;
}
