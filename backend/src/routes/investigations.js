// Agent investigations: run one on a stuck payment or refund, list them, and record a human's decision on the proposed action (A5).
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { notFound } from '../lib/errors.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as service from '../services/investigationService.js';

export const createSchema = z
  .object({ subjectType: z.enum(['payment', 'refund']), subjectId: z.string().min(1).max(64) })
  .strict();
export const decisionSchema = z
  .object({ decision: z.enum(['approved', 'rejected']), note: z.string().max(500).optional() })
  .strict();

/** @param {Awaited<ReturnType<typeof service.list>>[number] | InstanceType<typeof import('../models/investigation.js').Investigation>} d */
export const view = (d) => ({
  id: String(d._id),
  subjectType: d.subjectType,
  subjectId: d.subjectId,
  paymentId: d.paymentId,
  rootCause: d.rootCause,
  summary: d.summary,
  evidence: d.evidence ?? [],
  proposal: {
    action: d.proposal.action,
    targetId: d.proposal.targetId ?? null,
    reason: d.proposal.reason ?? '',
  },
  steps: d.steps,
  status: d.status,
  decidedAt: d.decidedAt ?? null,
  note: d.note ?? null,
  createdAt: d.createdAt,
});

/** @typedef {import('express').Request} Req @typedef {import('express').Response} Res */

/** @param {Req} req @param {Res} res */
const listInvestigations = async (req, res) => {
  res.json(ok((await service.list(getPrincipal(req).merchantId)).map(view)));
};

/** @param {import('../lib/aiClient.js').AiClient} aiClient */
const investigate = (aiClient) => async (/** @type {Req} */ req, /** @type {Res} */ res) => {
  const b = /** @type {z.infer<typeof createSchema>} */ (getValidated(req, 'body'));
  const merchantId = getPrincipal(req).merchantId;
  const doc = await service.investigate(aiClient, merchantId, b.subjectType, b.subjectId);
  res.status(201).json(ok(view(doc)));
};

/** A human's decision on the proposed action. @param {Req} req @param {Res} res */
const decide = async (req, res) => {
  const b = /** @type {z.infer<typeof decisionSchema>} */ (getValidated(req, 'body'));
  const p = getPrincipal(req);
  const doc = await service.decide(p.merchantId, String(req.params.id), {
    decision: b.decision,
    userId: String(p.userId ?? ''),
    note: b.note,
  });
  if (!doc) throw notFound('No open proposal with that id');
  res.json(ok(view(doc)));
};

/** @param {import('../config.js').Config} config @param {import('../lib/aiClient.js').AiClient} aiClient */
export function createInvestigationsRouter(config, aiClient) {
  const router = Router();
  router.use(authenticate(config));
  router.get('/', requirePermission('ledger:read'), listInvestigations);
  router.post(
    '/',
    requirePermission('ledger:read'),
    idempotent(),
    validate('body', createSchema),
    investigate(aiClient),
  );
  const decision = [
    requirePermission('refunds:create'),
    idempotent(),
    validate('body', decisionSchema),
  ];
  router.post('/:id/decision', ...decision, decide);
  return router;
}
