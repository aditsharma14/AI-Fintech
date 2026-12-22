// Chargeback evidence packs: draft from one payment's facts, edit, export (A4). The AI only proposes text; nothing is sent anywhere.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as service from '../services/evidencePackService.js';

export const REASONS = [
  'general',
  'fraudulent',
  'product_not_received',
  'duplicate',
  'amount_incorrect',
];
export const createSchema = z
  .object({ paymentId: z.string().min(1).max(64), reason: z.enum(REASONS).default('general') })
  .strict();
export const editSchema = z
  .object({
    claims: z
      .array(
        z
          .object({
            text: z.string().trim().min(1).max(600),
            cites: z.array(z.string().max(64)).max(20),
          })
          .strict(),
      )
      .max(50),
  })
  .strict();

/** @typedef {InstanceType<typeof import('../models/evidencePack.js').EvidencePack>} EvidenceDoc */

/** @param {EvidenceDoc} d */
export const view = (d) => ({
  id: String(d._id),
  paymentId: d.paymentId,
  reason: d.reason,
  claims: d.claims.map((c) => ({ text: c.text, cites: [...c.cites] })),
  facts: d.facts.map((f) => ({ id: f.id, kind: f.kind, text: f.text })),
  dropped: d.dropped,
  edited: d.edited,
  status: d.status,
  exportedAt: d.exportedAt ?? null,
  createdAt: d.createdAt,
});

/** @param {import('../config.js').Config} config @param {import('../lib/aiClient.js').AiClient} aiClient */
export function createEvidencePacksRouter(config, aiClient) {
  const router = Router();
  router.use(authenticate(config));

  router.post(
    '/',
    requirePermission('refunds:create'),
    idempotent(),
    validate('body', createSchema),
    async (req, res) => {
      const b = /** @type {z.infer<typeof createSchema>} */ (getValidated(req, 'body'));
      const doc = await service.draft(
        aiClient,
        getPrincipal(req).merchantId,
        b.paymentId,
        b.reason,
      );
      res.status(201).json(ok(view(doc)));
    },
  );

  router.get('/:id', requirePermission('ledger:read'), async (req, res) => {
    res.json(ok(view(await service.get(getPrincipal(req).merchantId, String(req.params.id)))));
  });

  router.patch(
    '/:id',
    requirePermission('refunds:create'),
    idempotent(),
    validate('body', editSchema),
    async (req, res) => {
      const b = /** @type {z.infer<typeof editSchema>} */ (getValidated(req, 'body'));
      const doc = await service.edit(getPrincipal(req).merchantId, String(req.params.id), b.claims);
      res.json(ok(view(doc)));
    },
  );

  router.post(
    '/:id/export',
    requirePermission('refunds:create'),
    idempotent(),
    async (req, res) => {
      const { doc, markdown } = await service.exportPack(
        getPrincipal(req).merchantId,
        String(req.params.id),
      );
      res.json(ok({ ...view(doc), markdown }));
    },
  );
  return router;
}
