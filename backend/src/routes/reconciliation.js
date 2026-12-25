// Reconciliation exceptions: what the three-way match could not explain, scoped to the merchant (rule 7).
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { notFound } from '../lib/errors.js';
import { actorOf, getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';
import * as service from '../services/reconciliationService.js';
import { reportsOf } from '../lib/reviewReports.js';
import * as resolution from '../services/exceptionResolutionService.js';

export const listSchema = z
  .object({ status: z.enum(['open', 'resolved']).default('open') })
  .strict();
// The note is the record of why the exception was closed, so it is required.
// A hold (capture_mismatch, refund_mismatch) also needs an outcome; the service says which ones the exception's reason allows.
export const resolveSchema = z
  .object({
    note: z.string().trim().min(1).max(500),
    outcome: z
      .enum([
        'customer_refunded_at_gateway',
        'not_charged',
        'settle',
        'release',
        'book_refund',
        'not_refunded',
        'recorded_elsewhere',
        'book_external_refund',
        'book_gateway_amount',
      ])
      .optional(),
    // With several reports on one review: the figures chosen to book, and how many reports the person had seen.
    figures: z
      .object({ amount: z.number().int().positive(), currency: z.string().trim().min(1).max(8) })
      .strict()
      .optional(),
    seen: z.number().int().min(1).optional(),
  })
  .strict();

/** @param {{ paymentId?: unknown, reason: string, reference: string }} e */
const paymentOf = (e) =>
  e.paymentId
    ? String(e.paymentId)
    : ['capture_mismatch', 'dispute_anomaly'].includes(e.reason)
      ? e.reference
      : null;

/**
 * @param
 * {{ _id: unknown, paymentId?: unknown, gateway: string, date: string, reason: string, reference: string, expected?: number | null,
 *     actual?: number | null, expectedCurrency?: string | null, actualCurrency?: string | null, gatewayRef?: string | null,
 *     status: string, note?: string | null, outcome?: string | null, createdAt?: Date, refundable?: number | null,
 *     refundableCurrency?: string | null, reports?: Array<{ amount?: number | null, currency?: string | null, at?: Date | null }> | null }}
 * e
 */
const view = (e) => ({
  id: String(e._id),
  gateway: e.gateway,
  date: e.date,
  reason: e.reason,
  reference: e.reference,
  // The payment it is about: a refund review names it; a held capture or a dispute anomaly uses it as its reference.
  paymentId: paymentOf(e),
  expected: e.expected ?? null,
  actual: e.actual ?? null,
  expectedCurrency: e.expectedCurrency ?? null,
  actualCurrency: e.actualCurrency ?? null,
  gatewayRef: e.gatewayRef ?? null,
  // Every distinct figure the gateway reported while this was open: a person books one of them.
  reports: reportsOf(e).map((r) => ({ amount: r.amount, currency: r.currency })),
  status: e.status,
  note: e.note ?? null,
  outcome: e.outcome ?? null,
  // What the payment can still refund, on a refund review (null otherwise).
  refundable: e.refundable ?? null,
  refundableCurrency: e.refundableCurrency ?? null,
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
      const done = await resolution.resolveException(
        actorOf(getPrincipal(req)),
        String(req.params.id),
        body,
      );
      if (!done) throw notFound('Exception not found');
      res.json(ok(view(done)));
    },
  );
  return router;
}
