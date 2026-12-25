// A refund the gateway settled at other figures than we asked: held for a person, or a repeat reported for review.
import { logger } from '../../lib/logger.js';
import * as exceptions from '../../repositories/reconExceptionRepo.js';
import * as refundRepo from '../../repositories/refundRepo.js';
import { formatAmount } from '../../lib/money.js';
import { currencyOf } from './shared.js';

/** @typedef {import('./shared.js').Session} Session */
/** @typedef {import('./shared.js').PaymentDoc} PaymentDoc */
/** @typedef {import('./shared.js').Observed} Observed */

/** What the exception says when the gateway reports a refund again under another id or with other figures. */
// Stryker disable StringLiteral: static: evaluated at module load, which the Stryker vitest runner does not reload per mutant; pinned word
// for word by webhookHolds.test.js and r9ExternalRefund.test.js
export const REPEATED_NOTE =
  'the gateway reports this refund again with another id or other figures: it may have refunded twice';
// Stryker restore StringLiteral

/**
 * A second gateway refund id under one of our refunds gets a review of its own (a refund booked once per gateway id), whatever the first
 * one did.
 * @param {PaymentDoc} p
 * @param {string} refundId
 * @param {{ gatewayRef: string, expected: number, actual?: number, actualCurrency?: string }} what
 * @param {Session} session
 */
export async function openRepeated(
  p,
  refundId,
  { gatewayRef, expected, actual, actualCurrency },
  session,
) {
  await exceptions.openOnce(
    {
      merchantId: p.merchantId,
      gateway: String(p.gateway),
      reason: 'refund_repeated',
      reference: `${refundId}:${gatewayRef}`,
      paymentId: p._id,
      gatewayRef,
      expected,
      expectedCurrency: currencyOf(p),
      actual,
      actualCurrency,
      note: REPEATED_NOTE,
    },
    session,
  );
}

/**
 * Opens a reconciliation exception for a refund whose gateway amount or currency differs from ours; the refund stays unsettled.
 * @param {PaymentDoc} p
 * @param {{ refundId: string, expected: number, difference: string, seen: Observed, gatewayRefundId: string }} what
 * @param {Session} session
 */
export async function holdRefund(
  p,
  { refundId, expected, difference, seen, gatewayRefundId },
  session,
) {
  const actual = typeof seen.amount === 'number' ? seen.amount : undefined;
  const actualCurrency = typeof seen.currency === 'string' ? seen.currency : undefined;
  const waiting = await exceptions.openFor(p.merchantId, 'refund_mismatch', refundId, session);
  if (waiting?.gatewayRef && waiting.gatewayRef !== gatewayRefundId)
    return openRepeated(
      p,
      refundId,
      { gatewayRef: gatewayRefundId, expected, actual, actualCurrency },
      session,
    );
  const made = actual === undefined ? 'no amount' : formatAmount(actual, actualCurrency);
  await exceptions.openOnce(
    {
      merchantId: p.merchantId,
      gateway: p.gateway ?? 'unknown',
      reason: 'refund_mismatch',
      reference: refundId,
      paymentId: p._id,
      expected,
      expectedCurrency: currencyOf(p),
      actual,
      actualCurrency,
      gatewayRef: gatewayRefundId,
      note: `the gateway refunded ${made} and we asked for ${formatAmount(expected, currencyOf(p))}`,
    },
    session,
  );
  await refundRepo.hold(refundId, session);
  logger.error(
    { refundId, difference },
    'refund does not match what the gateway processed: held for review',
  );
}
