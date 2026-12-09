// Payment rules: create a payment on a gateway, read payments with their timeline and ledger entries.
import { GatewayError, conflict, notFound } from '../lib/errors.js';
import { buildPage } from '../lib/pagination.js';
import * as orderRepo from '../repositories/orderRepo.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';
import * as ledgerRepo from '../repositories/ledgerRepo.js';
import { transition } from './paymentStateMachine.js';

/** @typedef {import('../lib/gatewayClient.js').GatewayClient} GatewayClient */
/** @typedef {import('../lib/aiClient.js').AiClient} AiClient */
/** @typedef {{ _id: unknown, orderId: unknown, gateway: string, amount: number, refundedAmount?: number | null, currency: string, status: string, gatewayPaymentId?: string | null, checkoutUrl?: string | null, riskScore?: number | null, riskDecision?: string | null, riskReasons?: string[] | null, createdAt?: Date, updatedAt?: Date }} PaymentLike */

/** @param {PaymentLike} p */
export const paymentView = (p) => ({
  id: String(p._id),
  orderId: String(p.orderId),
  gateway: p.gateway,
  amount: p.amount,
  refundedAmount: p.refundedAmount ?? 0,
  currency: p.currency,
  status: p.status,
  gatewayPaymentId: p.gatewayPaymentId ?? null,
  checkoutUrl: p.checkoutUrl ?? null,
  riskScore: p.riskScore ?? null,
  riskDecision: p.riskDecision ?? null,
  riskReasons: p.riskReasons ?? [],
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

/**
 * @param {{ gatewayClient: GatewayClient, aiClient: AiClient }} deps
 * @param {string} merchantId @param {string} orderId @param {{ gateway: string }} input
 */
export async function createPayment(deps, merchantId, orderId, input) {
  const order = await orderRepo.findById(merchantId, orderId);
  if (!order) throw notFound('Order not found');
  if (order.status === 'paid') throw conflict('Order is already paid', 'ORDER_ALREADY_PAID');

  const payment = await paymentRepo.create({
    merchantId,
    orderId: order._id,
    gateway: input.gateway,
    amount: order.amount,
    currency: order.currency,
  });
  // The AI only scores. Its answer is stored for humans; it never changes what happens to this payment.
  const risk = await deps.aiClient.score({
    amount: order.amount,
    currency: order.currency,
    gateway: input.gateway,
    hourOfDay: new Date().getUTCHours(),
    attemptsLastHour: await paymentRepo.countSince(merchantId, new Date(Date.now() - 3600_000)),
  });
  await paymentRepo.setRisk(merchantId, String(payment._id), risk);
  // Definite rejection: nothing exists at the gateway, so the payment fails now. Unknown outcome (timeout): the
  // gateway may have created it, so it stays `created` for the sweeper to resolve by reference (never an orphan).
  /** @type {{ gatewayPaymentId: string, checkoutUrl: string }} */
  let gw;
  try {
    gw = await deps.gatewayClient.createPayment({
      gateway: input.gateway,
      paymentId: String(payment._id),
      amount: order.amount,
      currency: order.currency,
    });
  } catch (err) {
    if (err instanceof GatewayError && err.outcome === 'rejected') {
      await transition(merchantId, String(payment._id), 'failed', { reason: 'gateway_rejected' });
    }
    throw err;
  }
  const pending = await transition(merchantId, String(payment._id), 'pending', {
    reason: 'gateway_accepted',
    patch: {
      gatewayPaymentId: gw.gatewayPaymentId,
      checkoutUrl: gw.checkoutUrl,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    },
  });
  return paymentView(pending);
}

/** @param {string} merchantId @param {string} id */
export async function getPayment(merchantId, id) {
  const payment = await paymentRepo.findById(merchantId, id);
  if (!payment) throw notFound('Payment not found');
  const entries = await ledgerRepo.listByReference(merchantId, String(payment._id));
  const refunds = await refundRepo.listForPayment(merchantId, String(payment._id));
  return {
    ...paymentView(payment),
    timeline: payment.history,
    refunds: refunds.map((r) => ({
      id: String(r._id),
      amount: r.amount,
      status: r.status,
      reason: r.reason ?? null,
      createdAt: r.createdAt,
    })),
    ledgerEntries: entries.map((e) => ({
      id: String(e._id),
      reversalOf: e.reversalOf ? String(e.reversalOf) : null,
      lines: e.lines,
      createdAt: e.createdAt,
    })),
  };
}

/** @param {string} merchantId @param {{ limit: number, cursor?: string, status?: string, gateway?: string, orderId?: string, from?: Date, to?: Date }} q */
export async function listPayments(merchantId, q) {
  const { limit, cursor, ...filters } = q;
  const page = buildPage(await paymentRepo.list(merchantId, filters, limit + 1, cursor), limit);
  return { items: page.items.map(paymentView), nextCursor: page.nextCursor };
}
