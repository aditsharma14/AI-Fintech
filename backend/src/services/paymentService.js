// Payment rules: create a payment on a gateway, read payments with their timeline and ledger entries.
import { createHash } from 'node:crypto';
import { GatewayError, conflict, notFound } from '../lib/errors.js';
import { buildPage } from '../lib/pagination.js';
import { refundableOf } from '../lib/refundable.js';
import * as orderRepo from '../repositories/orderRepo.js';
import { runTransaction } from '../db/transaction.js';
import * as commands from './gatewayCommands.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as exceptions from '../repositories/reconExceptionRepo.js';
import * as ledgerRepo from '../repositories/ledgerRepo.js';
import { transition } from './paymentStateMachine.js';

/** @typedef {import('../lib/gatewayClient.js').GatewayClient} GatewayClient */
/** @typedef {import('../lib/aiClient.js').AiClient} AiClient */
/**
 * @typedef
 * {{ _id: unknown, orderId: unknown, gateway: string, amount: number, refundedAmount?: number | null, refundPending?: number | null,
 *     disputedAmount?: number | null, currency: string, status: string, captureHold?: { reason?: string | null,
 *     at?: Date | null } | null, gatewayPaymentId?: string | null, checkoutUrl?: string | null, riskScore?: number | null,
 *     riskDecision?: string | null, riskReasons?: string[] | null, riskModelVersion?: string | null, createdAt?: Date,
 *     updatedAt?: Date }}
 * PaymentLike
 */

/** @param {PaymentLike['captureHold']} hold */
const holdView = (hold) => (hold?.reason ? { reason: hold.reason, at: hold.at ?? null } : null);

/** @param {PaymentLike} p */
export const paymentView = (p) => ({
  id: String(p._id),
  orderId: String(p.orderId),
  gateway: p.gateway,
  amount: p.amount,
  refundedAmount: p.refundedAmount ?? 0,
  refundPending: p.refundPending ?? 0,
  disputedAmount: p.disputedAmount ?? 0,
  refundableAmount: refundableOf(p),
  currency: p.currency,
  status: p.status,
  captureHold: holdView(p.captureHold),
  gatewayPaymentId: p.gatewayPaymentId ?? null,
  checkoutUrl: p.checkoutUrl ?? null,
  riskScore: p.riskScore ?? null,
  riskDecision: p.riskDecision ?? null,
  riskReasons: p.riskReasons ?? [],
  riskModelVersion: p.riskModelVersion ?? null,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

/**
 * Hashes risk identifiers with the merchant id as salt, so raw IPs/card tokens are never stored.
 * @param {string} merchantId @param {{ customerIp?: string, deviceId?: string, cardToken?: string }} [ctx]
 */
function hashRiskContext(merchantId, ctx) {
  if (!ctx) return undefined;
  const h = (/** @type {string | undefined} */ v) =>
    v === undefined ? undefined : createHash('sha256').update(`${merchantId}:${v}`).digest('hex');
  return { ipHash: h(ctx.customerIp), deviceHash: h(ctx.deviceId), tokenHash: h(ctx.cardToken) };
}

/**
 * The payment and the intent to call the gateway are stored together, before the call (B2).
 * @param {string} merchantId @param {{ _id: unknown, amount: number, currency: string }} order
 * @param {{ gateway: string, riskContext?: { customerIp?: string, deviceId?: string, cardToken?: string } }} input
 */
const storePayment = (merchantId, order, input) =>
  runTransaction('payment_create', async (session) => {
    const created = await paymentRepo.create(
      {
        merchantId,
        orderId: order._id,
        gateway: input.gateway,
        riskContext: hashRiskContext(merchantId, input.riskContext),
        amount: order.amount,
        currency: order.currency,
      },
      session,
    );
    await commands.recordIntent(session, {
      type: 'create_payment',
      merchantId,
      aggregateId: String(created._id),
      gateway: input.gateway,
    });
    return created;
  });

/**
 * AI scoring is NOT done here: it runs later in the worker (riskScorer), so a slow or dead AI never delays a payment (D26).
 * Definite rejection: nothing exists at the gateway, so the payment fails now. Unknown outcome (timeout): the gateway may have created it,
 * so it stays `created` for the sweeper to resolve by reference (never an orphan).
 * @param {{ gatewayClient: import('../lib/gatewayClient.js').GatewayClient }} deps @param {string} merchantId
 * @param {{ _id: unknown, gateway: string }} payment @param {{ amount: number, currency: string }} order
 * @returns {Promise<{ gatewayPaymentId: string, checkoutUrl: string }>}
 */
async function callGateway(deps, merchantId, payment, order) {
  try {
    return await deps.gatewayClient.createPayment({
      gateway: payment.gateway,
      paymentId: String(payment._id),
      amount: order.amount,
      currency: order.currency,
    });
  } catch (err) {
    if (err instanceof GatewayError && err.outcome === 'rejected') {
      await transition(merchantId, String(payment._id), 'failed', { reason: 'gateway_rejected' });
      await commands.recordOutcome('create_payment', String(payment._id), 'rejected');
    }
    throw err;
  }
}

/**
 * @param {{ gatewayClient: GatewayClient, aiClient: AiClient }} deps
 * @param {string} merchantId
 * @param {string} orderId
 * @param {{ gateway: string, riskContext?: { customerIp?: string, deviceId?: string, cardToken?: string } }} input
 */
export async function createPayment(deps, merchantId, orderId, input) {
  const order = await orderRepo.findById(merchantId, orderId);
  if (!order) throw notFound('Order not found');
  if (order.status === 'paid') throw conflict('Order is already paid', 'ORDER_ALREADY_PAID');

  const payment = await storePayment(merchantId, order, input);
  const gw = await callGateway(deps, merchantId, payment, order);
  const pending = await transition(merchantId, String(payment._id), 'pending', {
    reason: 'gateway_accepted',
    patch: {
      gatewayPaymentId: gw.gatewayPaymentId,
      checkoutUrl: gw.checkoutUrl,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    },
  });
  await commands.recordOutcome('create_payment', String(payment._id), 'confirmed');
  return paymentView(pending);
}

/** @param {string} merchantId @param {string} id */
export async function getPayment(merchantId, id) {
  const payment = await paymentRepo.findById(merchantId, id);
  if (!payment) throw notFound('Payment not found');
  const entries = await ledgerRepo.listByReference(merchantId, String(payment._id));
  const refunds = await refundRepo.listForPayment(merchantId, String(payment._id));
  const reviewReason = await exceptions.blockingReason(merchantId, String(payment._id));
  return {
    ...paymentView(payment),
    timeline: payment.history,
    refunds: refunds.map((r) => ({
      id: String(r._id),
      amount: r.amount,
      status: r.status,
      reason: r.reason ?? null,
      held: Boolean(r.heldAt),
      createdAt: r.createdAt,
    })),
    underReview: reviewReason !== null,
    reviewReason,
    ledgerEntries: entries.map((e) => ({
      id: String(e._id),
      reversalOf: e.reversalOf ? String(e.reversalOf) : null,
      lines: e.lines,
      createdAt: e.createdAt,
    })),
  };
}

/**
 * @param {string} merchantId
 * @param {{ limit: number, cursor?: string, status?: string, gateway?: string, orderId?: string, from?: Date, to?: Date }} q
 */
export async function listPayments(merchantId, q) {
  const { limit, cursor, ...filters } = q;
  const page = buildPage(await paymentRepo.list(merchantId, filters, limit + 1, cursor), limit);
  return { items: page.items.map(paymentView), nextCursor: page.nextCursor };
}
