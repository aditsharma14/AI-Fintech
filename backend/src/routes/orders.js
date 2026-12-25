// Order routes: auth -> permission -> validate -> one service call -> respond.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { badRequest } from '../lib/errors.js';
import { paiseSchema } from '../lib/money.js';
import { GATEWAYS } from '../lib/gateways.js';
import { paginationShape } from '../lib/pagination.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as orderService from '../services/orderService.js';
import * as paymentService from '../services/paymentService.js';

export const createSchema = z
  .object({ amount: paiseSchema, receipt: z.string().max(100).optional() })
  .strict();
const riskContextSchema = z
  .object({
    customerIp: z.string().min(1).max(64),
    deviceId: z.string().min(1).max(128),
    cardToken: z.string().min(1).max(128),
  })
  .partial()
  .strict();
export const paymentSchema = z
  .object({ gateway: z.enum(GATEWAYS), riskContext: riskContextSchema.optional() })
  .strict();
export const listSchema = z.object(paginationShape).strict();

/**
 * @param {import('../config.js').Config} config
 * @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient, aiClient: import('../lib/aiClient.js').AiClient }} deps
 */
export function createOrdersRouter(config, deps) {
  const router = Router();
  router.use(authenticate(config));

  router.post(
    '/',
    requirePermission('payments:create'),
    idempotent(),
    validate('body', createSchema),
    async (req, res) => {
      const body = /** @type {z.infer<typeof createSchema>} */ (getValidated(req, 'body'));
      res.status(201).json(ok(await orderService.createOrder(getPrincipal(req).merchantId, body)));
    },
  );

  router.get(
    '/',
    requirePermission('payments:read'),
    validate('query', listSchema),
    async (req, res) => {
      const q = /** @type {z.infer<typeof listSchema>} */ (getValidated(req, 'query'));
      const { items, nextCursor } = await orderService.listOrders(getPrincipal(req).merchantId, q);
      res.json(ok(items, { nextCursor, limit: q.limit }));
    },
  );

  router.get('/:id', requirePermission('payments:read'), async (req, res) => {
    res.json(ok(await orderService.getOrder(getPrincipal(req).merchantId, String(req.params.id))));
  });

  router.post(
    '/:id/payments',
    requirePermission('payments:create'),
    idempotent(),
    validate('body', paymentSchema),
    async (req, res) => {
      const body = /** @type {z.infer<typeof paymentSchema>} */ (getValidated(req, 'body'));
      if (body.gateway === 'razorpay' && config.RAZORPAY_ENABLED !== 'true')
        throw badRequest('This gateway is not enabled', 'GATEWAY_DISABLED');
      const payment = await paymentService.createPayment(
        deps,
        getPrincipal(req).merchantId,
        String(req.params.id),
        body,
      );
      res.status(201).json(ok(payment));
    },
  );
  return router;
}
