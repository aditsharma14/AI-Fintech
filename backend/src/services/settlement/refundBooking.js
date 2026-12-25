// Booking a refund the gateway made that no request of ours explains, by a person's decision, within what the payment can still take.
import * as refundRepo from '../../repositories/refundRepo.js';
import * as paymentRepo from '../../repositories/paymentRepo.js';
import { conflict } from '../../lib/errors.js';
import * as ledgerService from '../ledgerService.js';
import { currencyOf } from './shared.js';
import { applyRefundProcessed } from './refundSettle.js';

/** @typedef {import('./shared.js').Session} Session */
/** @typedef {import('./shared.js').PaymentDoc} PaymentDoc */

/**
 * What a person may book from the gateway's own report of a refund: a whole number of paise in the payment's currency, under an id not yet
 * booked.
 * @param {PaymentDoc} p
 * @param {{ amount?: unknown, currency?: unknown, gatewayRefundId: string }} gw
 * @param {string | null} ownRefundId
 * @param {Session} session
 * @returns {Promise<number>} the amount to book
 */
async function assertBookable(p, gw, ownRefundId, session) {
  if (gw.currency !== currencyOf(p))
    throw conflict(
      `The gateway refunded in ${String(gw.currency ?? 'an unknown currency')}, the payment is in ${currencyOf(p)}: it cannot be booked here`,
      'REFUND_CURRENCY_MISMATCH',
    );
  if (typeof gw.amount !== 'number' || !Number.isSafeInteger(gw.amount) || gw.amount < 1)
    throw conflict('The gateway named no usable amount for this refund', 'REFUND_AMOUNT_UNKNOWN');
  const known = await refundRepo.findByGatewayId(
    String(p.merchantId),
    gw.gatewayRefundId,
    session,
    p.gateway,
  );
  if (known && String(known._id) !== ownRefundId)
    throw conflict(
      `The gateway refund ${gw.gatewayRefundId} is already booked`,
      'REFUND_ALREADY_BOOKED',
    );
  return gw.amount;
}

/**
 * Takes the amount out of what the payment can still refund (409 when it cannot), then posts the reservation Dr merchant_balance / Cr
 * refunds_payable.
 * Returns the payment as it is now, which the settlement must start from. An orphan refund was never counted on the payment, so it reserves
 * nothing.
 * @param {PaymentDoc} p
 * @param {{ _id: unknown, orphan?: boolean | null }} refund
 * @param {{ amount: number, keyPrefix: string }} what keyPrefix: a refund put back must not reuse the journal key of its first reservation
 * @param {Session} session
 */
async function reserveFor(p, refund, { amount, keyPrefix }, session) {
  const merchantId = String(p.merchantId);
  let now = p;
  if (!refund.orphan) {
    const reserved = await paymentRepo.reserveRefundCapacity(
      merchantId,
      String(p._id),
      amount,
      session,
    );
    if (!reserved)
      throw conflict(
        'The payment can no longer take this refund (it was refunded again, or is disputed): nothing was booked',
        'REFUND_NO_CAPACITY',
      );
    now = reserved;
  }
  await ledgerService.post(
    merchantId,
    [
      {
        account: refund.orphan ? 'gateway_receivable' : 'merchant_balance',
        side: 'debit',
        amount,
      },
      { account: 'refunds_payable', side: 'credit', amount },
    ],
    { reference: String(p._id), idempotencyKey: `${keyPrefix}:${String(refund._id)}`, session },
  );
  return now;
}

/**
 * The gateway really made a refund we had released or seen rejected, and a person confirmed it: book what the gateway really moved (its
 * amount, in
 * the payment's currency), put that reservation back (the payment must still be able to take it), then settle it through the one refund
 * path.
 * Whatever our own request asked beyond that stays free. All in the caller's transaction.
 * @param {PaymentDoc} p @param {{ _id: unknown, amount: number, orphan?: boolean | null }} refund
 * @param {{ gatewayRefundId: string, amount?: unknown, currency?: unknown }} gw @param {Session} session
 */
export async function rebookReleasedRefund(p, refund, gw, session) {
  const refundId = String(refund._id);
  const amount = await assertBookable(p, gw, refundId, session);
  const now = await reserveFor(p, refund, { amount, keyPrefix: 'refund-rereserve' }, session);
  await refundRepo.reopen(refundId, amount, session);
  return applyRefundProcessed(
    now,
    { refundId, amount, gatewayRefundId: gw.gatewayRefundId },
    session,
    { amount, currency: currencyOf(now) },
  );
}

/**
 * A refund the gateway made that we never asked for (or a second one for a refund we booked), confirmed by a person: record it with the
 * gateway's id
 * and amount through the one refund path, within what the payment can still take. It is never sent to the gateway: it already happened.
 * @param {PaymentDoc} p @param {{ gatewayRefundId: string, amount?: unknown, currency?: unknown }} gw @param {Session} session
 */
export async function bookExternalRefund(p, gw, session) {
  const own = await refundRepo.findByGatewayId(
    String(p.merchantId),
    gw.gatewayRefundId,
    session,
    p.gateway,
  );
  // The gateway's own id already belongs to a refund of ours that nobody has settled: that refund is the one the gateway made, so it is
  // settled, not booked a second time.
  if (own && ['pending', 'unknown'].includes(own.status))
    return applyRefundProcessed(
      p,
      { refundId: String(own._id), amount: own.amount, gatewayRefundId: gw.gatewayRefundId },
      session,
      { amount: gw.amount, currency: gw.currency },
    );
  const amount = await assertBookable(p, gw, null, session);
  const refund = await refundRepo.create(
    {
      merchantId: p.merchantId,
      paymentId: p._id,
      amount,
      reason: 'made at the gateway outside this system; recorded by a person',
    },
    session,
  );
  const now = await reserveFor(p, refund, { amount, keyPrefix: 'refund-reserve' }, session);
  return applyRefundProcessed(
    now,
    { refundId: String(refund._id), amount, gatewayRefundId: gw.gatewayRefundId },
    session,
    { amount, currency: currencyOf(now) },
  );
}
