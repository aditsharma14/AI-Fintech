// Reconciliation exceptions: what the three-way match could not explain, scoped to the merchant (rule 7).
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { notFound } from '../lib/errors.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as service from '../services/reconciliationService.js';

export const listSchema = z
  .object({ status: z.enum(['open', 'resolved']).default('open') })
  .strict();
// The note is the record of why the exception was closed, so it is required.
export const resolveSchema = z.object({ note: z.string().trim().min(1).max(500) }).strict();

/** @param {{ _id: unknown, gateway: string, date: string, reason: string, reference: string, expected?: number | null, actual?: number | null, status: string, note?: string | null, createdAt?: Date }} e */
const view = (e) => ({
  id: String(e._id),
  gateway: e.gateway,
  date: e.date,
  reason: e.reason,
  reference: e.reference,
  expected: e.expected ?? null,
  actual: e.actual ?? null,
  status: e.status,
  note: e.note ?? null,
  createdAt: e.createdAt,
});

/** @param {import('../config.js').Config} config */
export function createReconciliationRouter(config) {
  const router = Router();
  router.use(authenticate(config));

  router.get(
    '/exceptions',
    requirePermission('ledger:read'),
    validate('query', listSchema),
    async (req, res) => {
      const q = /** @type {z.infer<typeof listSchema>} */ (getValidated(req, 'query'));
      res.json(
        ok((await service.listExceptions(getPrincipal(req).merchantId, q.status)).map(view)),
      );
    },
  );

  router.post(
    '/exceptions/:id/resolve',
    requirePermission('refunds:create'),
    idempotent(),
    validate('body', resolveSchema),
    async (req, res) => {
      const body = /** @type {z.infer<typeof resolveSchema>} */ (getValidated(req, 'body'));
      const done = await service.resolveException(
        getPrincipal(req).merchantId,
        String(req.params.id),
        body.note,
      );
      if (!done) throw notFound('Exception not found');
      res.json(ok(view(done)));
    },
  );
  return router;
}
