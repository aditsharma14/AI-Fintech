// Agent investigations (A5): build a merchant-scoped read-only bundle, ask the AI service, re-validate, store as a proposal for a human.
import mongoose from 'mongoose';
import { Investigation } from '../models/investigation.js';
import { GatewayCommand } from '../models/gatewayCommand.js';
import { ReconException } from '../models/reconException.js';
import { WebhookEvent } from '../models/webhookEvent.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as outboxRepo from '../repositories/outboxRepo.js';
import * as ledgerRepo from '../repositories/ledgerRepo.js';
import { AppError, notFound } from '../lib/errors.js';

/** Seconds since a timestamp field of a document (0 when it is absent). @param {object} doc @param {'createdAt' | 'updatedAt'} field */
const age = (doc, field) => {
  const d = /** @type {Record<string, unknown>} */ (doc)[field];
  return d instanceof Date ? Math.max(0, Math.round((Date.now() - d.getTime()) / 1000)) : 0;
};

/** @param {string} merchantId @param {string} paymentId @param {NonNullable<Awaited<ReturnType<typeof paymentRepo.findById>>>} payment */
async function loadRelated(merchantId, paymentId, payment) {
  const refunds = await refundRepo.listForPayment(merchantId, paymentId);
  const [entries, hooks, deliveries, recon, commands] = await Promise.all([
    ledgerRepo.listByReference(merchantId, paymentId),
    payment.gatewayPaymentId
      ? WebhookEvent.find({ merchantId, gatewayPaymentId: payment.gatewayPaymentId })
          .sort({ _id: 1 })
          .limit(50)
          .lean()
      : [],
    outboxRepo.listForAggregate(merchantId, paymentId),
    ReconException.find({
      merchantId,
      reference: { $in: [paymentId, payment.gatewayPaymentId ?? ''] },
    })
      .limit(50)
      .lean(),
    GatewayCommand.find({
      merchantId,
      aggregateId: { $in: [payment._id, ...refunds.map((r) => r._id)] },
    }).lean(),
  ]);
  return { refunds, entries, hooks, deliveries, recon, commands };
}

/** The id of a record and its age. @param {{ _id: unknown }} r @param {'createdAt' | 'updatedAt'} [clock] */
const timed = (r, clock = 'createdAt') => ({ id: String(r._id), ageSeconds: age(r, clock) });

/** @param {NonNullable<Awaited<ReturnType<typeof paymentRepo.findById>>>} payment @param {string} paymentId */
const paymentFacts = (payment, paymentId) => ({
  id: paymentId,
  status: payment.status,
  amount: payment.amount,
  refundedAmount: payment.refundedAmount,
  refundPending: payment.refundPending,
  gateway: payment.gateway,
  gatewayPaymentId: payment.gatewayPaymentId ?? null,
  ageSeconds: age(payment, 'createdAt'),
  history: (payment.history ?? []).map((h) => ({ from: h.from, to: h.to, reason: h.reason })),
});

/**
 * @param {{ type: string, id: string }} subject
 * @param {string} paymentId
 * @param {NonNullable<Awaited<ReturnType<typeof paymentRepo.findById>>>} payment
 * @param {Awaited<ReturnType<typeof loadRelated>>} rel
 */
function shapeBundle(subject, paymentId, payment, rel) {
  const { refunds, entries, hooks, deliveries, recon, commands } = rel;
  return {
    subject,
    payment: paymentFacts(payment, paymentId),
    refunds: refunds.map((r) => ({ ...timed(r), status: r.status, amount: r.amount })),
    ledgerEntries: entries.map((e) => ({ id: String(e._id), key: e.idempotencyKey })),
    webhookEvents: hooks.map((h) => ({
      ...timed(h),
      type: h.type,
      status: h.status,
      note: h.note ?? null,
      attempts: h.attempts,
    })),
    deliveries: deliveries.map((d) => ({
      ...timed(d),
      type: d.type,
      status: d.status,
      attempts: d.attempts,
      lastError: d.lastError ?? null,
    })),
    reconExceptions: recon.map((x) => ({
      id: String(x._id),
      reason: x.reason,
      status: x.status,
      expected: x.expected ?? null,
      actual: x.actual ?? null,
    })),
    gatewayCommands: commands.map((c) => ({
      ...timed(c, 'updatedAt'),
      type: c.type,
      status: c.status,
    })),
  };
}

/**
 * Everything the agent may see about one payment, all loaded with the caller's merchantId. Identifiers are our own ids; no raw
 * IPs, cards or emails, and webhook bodies are never included (only type, status and the handling note).
 * @param {string} merchantId @param {'payment'|'refund'} subjectType @param {string} subjectId
 */
export async function buildBundle(merchantId, subjectType, subjectId) {
  let paymentId = subjectId;
  if (subjectType === 'refund') {
    const refund = await refundRepo.findById(subjectId);
    if (!refund || String(refund.merchantId) !== merchantId) throw notFound('Refund not found');
    paymentId = String(refund.paymentId);
  }
  const payment = await paymentRepo.findById(merchantId, paymentId);
  if (!payment) throw notFound('Payment not found');
  const rel = await loadRelated(merchantId, paymentId, payment);
  return shapeBundle({ type: subjectType, id: subjectId }, paymentId, payment, rel);
}

/** Every id the agent could legitimately cite or target for this bundle. @param {Awaited<ReturnType<typeof buildBundle>>} b */
export function bundleIds(b) {
  const ids = new Set([b.payment.id]);
  for (const list of [
    b.refunds,
    b.ledgerEntries,
    b.webhookEvents,
    b.deliveries,
    b.reconExceptions,
    b.gatewayCommands,
  ])
    for (const x of list) ids.add(x.id);
  return ids;
}

/**
 * @param {import('../lib/aiClient.js').AiClient} aiClient
 * @param {string} merchantId
 * @param {'payment'|'refund'} subjectType
 * @param {string} subjectId
 */
export async function investigate(aiClient, merchantId, subjectType, subjectId) {
  const bundle = await buildBundle(merchantId, subjectType, subjectId);
  const out = await aiClient.investigate?.(bundle, bundleIds(bundle));
  if (!out)
    throw new AppError(
      503,
      'INVESTIGATOR_UNAVAILABLE',
      'The investigator is unavailable right now',
    );
  const doc = await Investigation.create({
    merchantId,
    subjectType,
    subjectId,
    paymentId: bundle.payment.id,
    rootCause: out.report.rootCause,
    summary: out.report.summary,
    evidence: out.report.evidence,
    proposal: out.report.proposal,
    steps: out.steps,
    trace: out.trace,
    status: out.report.proposal.action === 'none' ? 'none' : 'proposed',
  });
  return doc;
}

/** @param {string} merchantId */
export const list = (merchantId) =>
  Investigation.find({ merchantId }).sort({ _id: -1 }).limit(50).lean();

/**
 * Records a human's decision on a proposal. It never executes anything.
 * @param {string} merchantId
 * @param {string} id
 * @param {{ decision: 'approved'|'rejected', userId: string, note?: string }} verdict
 */
export async function decide(merchantId, id, { decision, userId, note }) {
  if (!mongoose.isValidObjectId(id)) return null;
  return Investigation.findOneAndUpdate(
    { _id: id, merchantId, status: 'proposed' },
    { $set: { status: decision, decidedBy: userId, decidedAt: new Date(), note } },
    { returnDocument: 'after' },
  );
}
