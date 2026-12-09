// Payment read routes with strict filter validation (unknown query params -> 400).
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { GATEWAYS } from '../lib/gateways.js';
import { paginationShape } from '../lib/pagination.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { PAYMENT_STATUSES } from '../models/payment.js';
import * as paymentService from '../services/paymentService.js';

export const listSchema = z
  .object({
    ...paginationShape,
    status: z.enum(/** @type {[string, ...string[]]} */ (PAYMENT_STATUSES)).optional(),
    gateway: z.enum(GATEWAYS).optional(),
    orderId: z
      .string()
      .regex(/^[0-9a-f]{24}$/)
      .optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .strict();

/** @param {import('../config.js').Config} config */
export function createPaymentsRouter(config) {
  const router = Router();
  router.use(authenticate(config), requirePermission('payments:read'));

  router.get('/', validate('query', listSchema), async (req, res) => {
    const q = /** @type {z.infer<typeof listSchema>} */ (getValidated(req, 'query'));
    const { items, nextCursor } = await paymentService.listPayments(
      getPrincipal(req).merchantId,
      q,
    );
    res.json(ok(items, { nextCursor, limit: q.limit }));
  });

  router.get('/:id', async (req, res) => {
    res.json(
      ok(await paymentService.getPayment(getPrincipal(req).merchantId, String(req.params.id))),
    );
  });
  return router;
}
