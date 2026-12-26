// Merchant webhook settings and delivery log routes.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { paginationShape } from '../lib/pagination.js';
import { actorOf, getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as service from '../services/merchantWebhookService.js';

export const endpointSchema = z
  .object({
    url: z.string().url().max(500),
    rotateSecret: z.boolean().optional(),
    // With rotateSecret: how long the old secret keeps signing next to the new one (default 24 h, at most 7 days, 0 = none).
    overlapSeconds: z
      .number()
      .int()
      .min(0)
      .max(7 * 24 * 3600)
      .optional(),
  })
  .strict();
export const listSchema = z
  .object({
    ...paginationShape,
    status: z.enum(['pending', 'delivered', 'dead', 'skipped']).optional(),
  })
  .strict();

/** @typedef {import('express').Request} Req @typedef {import('express').Response} Res */

/** @param {boolean} allowPrivate */
const setEndpoint = (allowPrivate) => async (/** @type {Req} */ req, /** @type {Res} */ res) => {
  const body = /** @type {z.infer<typeof endpointSchema>} */ (getValidated(req, 'body'));
  res.json(ok(await service.setEndpoint(actorOf(getPrincipal(req)), body, allowPrivate)));
};

/** @param {Req} req @param {Res} res */
const getEndpoint = async (req, res) => {
  res.json(ok(await service.getEndpoint(getPrincipal(req).merchantId)));
};

/** @param {Req} req @param {Res} res */
const listDeliveries = async (req, res) => {
  const q = /** @type {z.infer<typeof listSchema>} */ (getValidated(req, 'query'));
  const { items, nextCursor } = await service.listDeliveries(getPrincipal(req).merchantId, q);
  res.json(ok(items, { nextCursor, limit: q.limit }));
};

/** @param {Req} req @param {Res} res */
const getDelivery = async (req, res) => {
  res.json(ok(await service.getDelivery(getPrincipal(req).merchantId, String(req.params.id))));
};

/** @param {Req} req @param {Res} res */
const redeliver = async (req, res) => {
  res.json(ok(await service.redeliver(getPrincipal(req).merchantId, String(req.params.id))));
};

/** @param {import('../config.js').Config} config */
export function createMerchantWebhooksRouter(config) {
  const router = Router();
  // Auth is per-route (not router.use) because this router is mounted at /api/v1 and must not capture other paths.
  const auth = authenticate(config);
  const allowPrivate = config.ALLOW_PRIVATE_WEBHOOK_URLS === 'true';
  const manage = requirePermission('webhooks:manage');
  const read = requirePermission('webhooks:read');
  const put = [auth, manage, idempotent({ secret: true }), validate('body', endpointSchema)];
  router.put('/webhook-endpoint', ...put, setEndpoint(allowPrivate));
  router.get('/webhook-endpoint', auth, read, getEndpoint);
  router.get('/webhook-deliveries', auth, read, validate('query', listSchema), listDeliveries);
  router.get('/webhook-deliveries/:id', auth, read, getDelivery);
  router.post('/webhook-deliveries/:id/redeliver', auth, manage, idempotent(), redeliver);
  return router;
}
