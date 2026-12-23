// Refund route: auth -> permission -> required Idempotency-Key -> validate -> one service call -> respond.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { paiseSchema } from '../lib/money.js';
import { actorOf, getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as refundService from '../services/refundService.js';

export const bodySchema = z
  .object({ amount: paiseSchema.optional(), reason: z.string().max(200).optional() })
  .strict();

/** @param {import('../config.js').Config} config @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient }} deps */
export function createRefundsRouter(config, deps) {
  const router = Router({ mergeParams: true });
  router.use(authenticate(config));

  router.post(
    '/:id/refunds',
    requirePermission('refunds:create'),
    idempotent({ required: true }),
    validate('body', bodySchema),
    async (req, res) => {
      const body = /** @type {z.infer<typeof bodySchema>} */ (getValidated(req, 'body'));
      const refund = await refundService.requestRefund(
        deps,
        getPrincipal(req).merchantId,
        String(req.params.id),
        { ...body, actor: actorOf(getPrincipal(req)) },
      );
      // 202: accepted; the payment status changes when the gateway confirms.
      res.status(202).json(ok(refund));
    },
  );
  return router;
}
