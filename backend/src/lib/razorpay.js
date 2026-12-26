// Razorpay (test mode) adapter behind the GatewayClient interface. Not wired into the API by default: see docs/razorpay.md.
// Our payment id is the order `receipt`; the Razorpay ORDER id is our gatewayPaymentId (it exists before the customer pays,
// and every payment attempt on the order carries it), so webhooks and refunds resolve back to one stable id.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { GatewayError } from './errors.js';
import { traceHeaders } from './trace.js';

const BASE_URL = 'https://api.razorpay.com';
const CHECKOUT_URL = 'https://api.razorpay.com/v1/checkout/embedded';
const MAX_RECEIPT = 40; // Razorpay's limit

/** @typedef {import('./gatewayClient.js').GatewayClient} GatewayClient */
/** @typedef {{ keyId: string, keySecret: string, baseUrl?: string, timeoutMs?: number, fetchImpl?: typeof fetch }} RazorpayOptions */

/** @param {number} status */
const outcomeForStatus = (status) =>
  status >= 400 && status < 500 && status !== 429 ? 'rejected' : 'unknown';

/**
 * One request. A 4xx (other than 429) means Razorpay definitely did nothing; everything else that is not a clean answer
 * is unknown. The credentials never appear in a thrown error.
 * @param {RazorpayOptions} o @param {string} method @param {string} path @param {unknown} [body]
 */
async function send(o, method, path, body) {
  const auth = Buffer.from(`${o.keyId}:${o.keySecret}`).toString('base64');
  let res;
  try {
    res = await (o.fetchImpl ?? fetch)(`${o.baseUrl ?? BASE_URL}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Basic ${auth}`,
        ...traceHeaders(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(o.timeoutMs ?? 5000),
    });
  } catch {
    throw new GatewayError('unknown');
  }
  if (!res.ok) throw new GatewayError(outcomeForStatus(res.status));
  try {
    return await res.json();
  } catch {
    throw new GatewayError('unknown');
  }
}

/**
 * @typedef {{ id?: string, receipt?: string, status?: unknown, order_id?: string, amount?: number, currency?: string }} RzpPayment
 * @typedef {{ id?: string, receipt?: string, amount?: number, currency?: string }} RzpRefund
 * @typedef {{ event?: string, payload?: { payment?: { entity?: RzpPayment }, refund?: { entity?: RzpRefund } } }} RzpHook
 */

/** @param {unknown} collection @returns {RzpPayment[]} */
const itemsOf = (collection) => {
  const items = /** @type {{ items?: unknown } | null | undefined} */ (collection)?.items;
  return Array.isArray(items) ? items : [];
};

/**
 * What the order's payments say, as our status words. An unrecognised status is unknown rather than a guess.
 * @param {RzpPayment[]} payments
 */
function statusOfPayments(payments) {
  const known = new Set(['created', 'authorized', 'captured', 'refunded', 'failed']);
  if (payments.some((p) => !known.has(/** @type {string} */ (p?.status))))
    throw new GatewayError('unknown');
  // `refunded` means it was captured and then fully refunded; refund state is tracked on our side.
  return payments.some((p) => p.status === 'captured' || p.status === 'refunded')
    ? 'captured'
    : 'pending';
}

/** @param {RazorpayOptions} o @param {string} orderId */
const paymentsOf = async (o, orderId) =>
  itemsOf(await send(o, 'GET', `/v1/orders/${encodeURIComponent(orderId)}/payments`));

/** Where the customer pays for one Razorpay order. @param {RazorpayOptions} o @param {unknown} orderId */
const checkoutUrlFor = (o, orderId) =>
  `${CHECKOUT_URL}?order_id=${encodeURIComponent(String(orderId))}&key_id=${encodeURIComponent(o.keyId)}`;

/** @param {RazorpayOptions} o @param {{ paymentId: string, amount: number, currency: string }} p */
async function createPayment(o, { paymentId, amount, currency }) {
  if (paymentId.length > MAX_RECEIPT) throw new GatewayError('rejected');
  const order = await send(o, 'POST', '/v1/orders', { amount, currency, receipt: paymentId });
  if (typeof order?.id !== 'string') throw new GatewayError('unknown');
  return { gatewayPaymentId: order.id, checkoutUrl: checkoutUrlFor(o, order.id) };
}

/** @param {RazorpayOptions} o @param {string} gatewayPaymentId */
async function getStatus(o, gatewayPaymentId) {
  const payments = await paymentsOf(o, gatewayPaymentId);
  const status = statusOfPayments(payments);
  // What was really charged: the captured payment's own amount and currency, never the order's.
  const charged = payments.find((p) => p.status === 'captured' || p.status === 'refunded');
  return { status, amount: charged?.amount, currency: charged?.currency };
}

/** @param {RazorpayOptions} o @param {string} reference */
async function findPayment(o, reference) {
  const [order] = itemsOf(
    await send(o, 'GET', `/v1/orders?receipt=${encodeURIComponent(reference)}`),
  );
  if (!order) return { status: /** @type {const} */ ('not_found') };
  return {
    status: /** @type {const} */ ('found'),
    gatewayPaymentId: order.id,
    checkoutUrl: checkoutUrlFor(o, order.id),
  };
}

/** @param {RazorpayOptions} o @param {{ gatewayPaymentId: string, amount: number, reference: string }} r */
async function createRefund(o, { gatewayPaymentId, amount, reference }) {
  const paid = (await paymentsOf(o, gatewayPaymentId)).find((p) => p.status === 'captured');
  if (!paid) throw new GatewayError('rejected'); // nothing captured, nothing to refund
  const path = `/v1/payments/${encodeURIComponent(String(paid.id))}/refund`;
  const refund = await send(o, 'POST', path, { amount, receipt: reference });
  if (typeof refund?.id !== 'string') throw new GatewayError('unknown');
  return { refundId: refund.id };
}

/** @param {RazorpayOptions} o @param {string} reference */
async function getRefundStatus(o, reference) {
  const refunds = itemsOf(await send(o, 'GET', '/v1/refunds?count=100'));
  const match = refunds.find((r) => r.receipt === reference);
  if (!match) return { status: /** @type {const} */ ('not_found') };
  if (match.status !== 'processed') throw new GatewayError('unknown'); // pending or failed: not an outcome yet
  return {
    status: /** @type {const} */ ('processed'),
    refundId: match.id,
    amount: match.amount,
    currency: match.currency,
  };
}

/** @param {RazorpayOptions} o @returns {GatewayClient} */
export function createRazorpayClient(o) {
  return {
    createPayment: (p) => createPayment(o, p),
    getStatus: (_gateway, gatewayPaymentId) => getStatus(o, gatewayPaymentId),
    findPayment: ({ reference }) => findPayment(o, reference),
    createRefund: (r) => createRefund(o, r),
    getRefundStatus: ({ reference }) => getRefundStatus(o, reference),
  };
}

/**
 * Razorpay signs the raw body with the webhook secret: hex HMAC-SHA256 in `X-Razorpay-Signature`. Pass two secrets while rotating.
 * @param {string | string[]} secrets @param {string | undefined} signature @param {string} rawBody
 * @returns {{ ok: true } | { ok: false, reason: 'missing' | 'malformed' | 'mismatch' }}
 */
export function verifyRazorpaySignature(secrets, signature, rawBody) {
  if (!signature) return { ok: false, reason: 'missing' };
  if (!/^[0-9a-f]{64}$/i.test(signature)) return { ok: false, reason: 'malformed' };
  const given = Buffer.from(signature, 'hex');
  const matches = [secrets]
    .flat()
    .some((s) => timingSafeEqual(createHmac('sha256', s).update(rawBody).digest(), given));
  return matches ? { ok: true } : { ok: false, reason: 'mismatch' };
}

/** @param {string} id @param {string} type @param {RzpPayment} payment */
const paymentEvent = (id, type, payment) => ({
  id,
  type,
  data: { gatewayPaymentId: payment.order_id, amount: payment.amount, currency: payment.currency },
});

/** @param {string} id @param {RzpPayment} payment @param {RzpRefund | undefined} refund */
const refundEvent = (id, payment, refund) =>
  refund?.id
    ? {
        id,
        type: 'refund.processed',
        data: {
          gatewayPaymentId: payment.order_id,
          refundId: refund.id,
          reference: refund.receipt,
          amount: refund.amount,
          currency: refund.currency,
        },
      }
    : null;

/** @param {RzpHook} hook */
const refundOf = (hook) => hook.payload?.refund?.entity;

/**
 * Maps a Razorpay webhook body to the event shape the webhook service already handles, or null when we do not act on it.
 * @param {string} eventId the `X-Razorpay-Event-Id` header @param {unknown} body
 */
export function mapRazorpayEvent(eventId, body) {
  const hook = /** @type {RzpHook} */ (body ?? {});
  const payment = hook.payload?.payment?.entity;
  if (typeof payment?.order_id !== 'string') return null;
  switch (hook.event) {
    case 'payment.captured':
    case 'payment.failed':
      return paymentEvent(eventId, hook.event, payment);
    case 'refund.processed':
      return refundEvent(eventId, payment, refundOf(hook));
    default:
      return null;
  }
}
