// The checks on each settlement-file row: chargebacks, refunds, payments and rows we do not list.
import mongoose from 'mongoose';
import { computeFees } from '../../lib/fees.js';
import { Payment } from '../../models/payment.js';
import { Refund } from '../../models/refund.js';
import { Dispute } from '../../models/dispute.js';
import { DAY_MS, SETTLEABLE, flag, chargebackOwner } from './shared.js';
import { settle, settleRefund, settleDispute } from './booking.js';

/** @typedef {import('./shared.js').Row} Row */
/** @typedef {import('./shared.js').Run} Run */
/** @typedef {import('./shared.js').Problem} Problem */

/** @param {Run} run @param {Row} row */
async function chargebackRow(run, row) {
  const amount = Math.abs(row.grossAmount);
  const dispute = await Dispute.findOne({
    gateway: run.gateway,
    gatewayDisputeId: row.reference,
  });
  if (dispute?.status === 'lost' && dispute.amount === amount) {
    if (dispute.settledAt) run.summary.alreadySettled += 1;
    else if (await settleDispute(dispute)) run.summary.settled += 1;
    return;
  }
  if (dispute?.status === 'lost')
    return flag(run, {
      merchantId: dispute.merchantId,
      reason: 'amount_mismatch',
      reference: row.reference,
      expected: dispute.amount,
      actual: amount,
    });
  // No lost dispute of ours explains this line (unknown, still open, or won): a human must decide how to book it.
  await flag(run, {
    merchantId: dispute?.merchantId ?? (await chargebackOwner(run, row)),
    reason: 'chargeback_unbooked',
    reference: row.reference,
    actual: amount,
  });
}

/**
 * What is wrong with a refund line, or null when it matches a processed refund.
 * @param {Row} row
 * @param {{ _id: unknown, merchantId: unknown, amount: number, status: string } | null} refund
 * @returns {Problem | null}
 */
function refundProblem(row, refund) {
  if (!refund || refund.status !== 'processed')
    return {
      merchantId: refund?.merchantId,
      reason: 'missing_in_ledger',
      reference: row.reference,
      actual: Math.abs(row.grossAmount),
    };
  if (-row.grossAmount !== refund.amount)
    return {
      merchantId: refund.merchantId,
      reason: 'amount_mismatch',
      reference: String(refund._id),
      expected: refund.amount,
      actual: -row.grossAmount,
    };
  if (row.fee + row.gst !== 0)
    return {
      merchantId: refund.merchantId,
      reason: 'fee_mismatch',
      reference: String(refund._id),
      expected: 0,
      actual: row.fee + row.gst,
    };
  return null;
}

/** @param {Run} run @param {Row} row */
async function refundRow(run, row) {
  const refund = mongoose.isValidObjectId(row.reference)
    ? await Refund.findById(row.reference)
    : null;
  const problem = refundProblem(row, refund);
  if (problem) return flag(run, problem);
  const matched = /** @type {NonNullable<typeof refund>} */ (refund);
  if (matched.settledAt) run.summary.alreadySettled += 1;
  else if (await settleRefund(matched)) run.summary.settled += 1;
}

/** A refund or chargeback line. @param {Run} run @param {Row} row @param {string} kind */
export async function otherRow(run, row, kind) {
  const key = `${kind}:${row.reference}`;
  if (run.seenOther.has(key))
    return flag(run, {
      reason: 'duplicate_row',
      reference: row.reference,
      actual: Math.abs(row.grossAmount),
    });
  run.seenOther.add(key);
  run.fileNet += row.paidNet ?? row.netAmount;
  return kind === 'chargeback' ? chargebackRow(run, row) : refundRow(run, row);
}

/**
 * What is wrong with a payment line, or null when it matches a settleable payment.
 * @param {Row} row
 * @param {{ _id: unknown, merchantId: unknown, amount: number, status: string } | null} payment
 * @returns {Problem | null}
 */
function paymentProblem(row, payment) {
  const merchantId = payment?.merchantId;
  if (!payment || !SETTLEABLE.includes(payment.status))
    return {
      merchantId,
      reason: 'missing_in_ledger',
      reference: row.reference,
      actual: row.grossAmount,
    };
  if (row.grossAmount !== payment.amount)
    return {
      merchantId,
      reason: 'amount_mismatch',
      reference: String(payment._id),
      expected: payment.amount,
      actual: row.grossAmount,
    };
  const { fee, gst } = computeFees(payment.amount);
  if (row.fee + row.gst !== fee + gst)
    return {
      merchantId,
      reason: 'fee_mismatch',
      reference: String(payment._id),
      expected: fee + gst,
      actual: row.fee + row.gst,
    };
  return null;
}

/**
 * Settles what the bank paid for a matched payment line (possibly partially).
 * @param {Run} run
 * @param {Row} row
 * @param {NonNullable<Awaited<ReturnType<typeof Payment.findOne>>>} payment
 */
async function settleLine(run, row, payment) {
  if (payment.settledAt) {
    run.summary.alreadySettled += 1;
    return;
  }
  const { fee, gst } = computeFees(payment.amount);
  const netAmount = payment.amount - fee - gst;
  const remaining = netAmount - (payment.settledNet ?? 0);
  const paid = row.paidNet ?? remaining;
  const base = {
    merchantId: payment.merchantId,
    reference: String(payment._id),
    expected: remaining,
    actual: paid,
  };
  if (paid > remaining || paid <= 0) return flag(run, { ...base, reason: 'amount_mismatch' });
  if (await settle(payment, netAmount, paid, run.date)) run.summary.settled += 1;
  if (paid < remaining) await flag(run, { ...base, reason: 'partial_settlement' });
}

/** A payment line: duplicate check, match, then settle. @param {Run} run @param {Row} row */
export async function paymentRow(run, row) {
  if (run.seen.has(row.gatewayPaymentId))
    return flag(run, {
      reason: 'duplicate_row',
      reference: row.reference,
      actual: row.grossAmount,
    });
  run.seen.add(row.gatewayPaymentId);
  run.fileNet += row.paidNet ?? row.netAmount;
  const payment = await Payment.findOne({
    gateway: /** @type {never} */ (run.gateway),
    gatewayPaymentId: row.gatewayPaymentId,
  });
  const problem = paymentProblem(row, payment);
  if (problem) return flag(run, problem);
  return settleLine(run, row, /** @type {NonNullable<typeof payment>} */ (payment));
}

/** Our side: processed or captured in the window the file covers, but absent from it. @param {Run} run */
export async function flagUnlisted(run) {
  const to = Date.parse(`${run.date}T00:00:00Z`);
  const window = { $gte: new Date(to - DAY_MS), $lt: new Date(to) };
  const ours = await Payment.find({
    gateway: /** @type {never} */ (run.gateway),
    settledAt: { $exists: false },
    history: { $elemMatch: { to: 'captured', at: window } },
  });
  for (const p of ours)
    if (!run.seen.has(String(p.gatewayPaymentId)))
      await flag(run, {
        merchantId: p.merchantId,
        reason: 'missing_in_settlement',
        reference: String(p._id),
        expected: p.amount,
      });
  // Refunds we processed in the window that the file does not list.
  const ourRefunds = await Refund.find({
    status: 'processed',
    settledAt: { $exists: false },
    updatedAt: window,
  });
  for (const r of ourRefunds)
    if (!run.seenOther.has(`refund:${r._id}`))
      await flag(run, {
        merchantId: r.merchantId,
        reason: 'missing_in_settlement',
        reference: String(r._id),
        expected: r.amount,
      });
}
