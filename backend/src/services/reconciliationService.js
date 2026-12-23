// Three-way reconciliation: gateway settlement file vs our ledger vs the bank statement (D29).
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { computeFees } from '../lib/fees.js';
import * as ledgerService from './ledgerService.js';
import { Payment } from '../models/payment.js';
import { Refund } from '../models/refund.js';
import { Dispute } from '../models/dispute.js';
import * as ledgerRepo from '../repositories/ledgerRepo.js';
import { ReconException } from '../models/reconException.js';

const DAY_MS = 24 * 3600 * 1000;
const SETTLEABLE = ['captured', 'partially_refunded', 'refunded'];

/**
 * @typedef {import('../../mockgw/settlement.js').SettlementRow} Row
 * @typedef {{ getSettlementFile(i: { gateway: string, date: string }): Promise<{ rows: Row[] }>, getBankStatement(i: { gateway: string, date: string }): Promise<{ amount: number, reference: string }> }} ReconSource
 */

/**
 * Records one exception (idempotent) and counts it.
 * @param {Record<string, number>} counts
 * @param {{ merchantId?: unknown, gateway: string, date: string, reason: 'missing_in_settlement' | 'missing_in_ledger' | 'duplicate_row' | 'amount_mismatch' | 'fee_mismatch' | 'bank_total_mismatch' | 'partial_settlement' | 'chargeback_unbooked' | 'capture_mismatch' | 'refund_mismatch' | 'dispute_anomaly', reference: string, expected?: number, actual?: number }} ex
 */
async function raise(counts, ex) {
  await ReconException.updateOne(
    { gateway: ex.gateway, date: ex.date, reason: ex.reason, reference: ex.reference },
    { $setOnInsert: ex },
    { upsert: true },
  );
  counts[ex.reason] = (counts[ex.reason] ?? 0) + 1;
}

/**
 * Books a payout (possibly partial) for one payment: Dr bank / Cr gateway_receivable in one transaction with the
 * running total on the payment. Replaying the same file finds the entry by its key and books nothing.
 * @param {{ _id: unknown, merchantId: unknown, settledNet?: number | null }} payment
 * @param {number} netAmount what the payment finally pays out @param {number} paid what the bank paid in this file @param {string} date
 */
async function settle(payment, netAmount, paid, date) {
  const before = payment.settledNet ?? 0;
  const key =
    before === 0 && paid === netAmount ? `settle:${payment._id}` : `settle:${payment._id}:${date}`;
  const session = await mongoose.startSession();
  try {
    let done = false;
    await withCountedTransaction(session, 'settle', async () => {
      done = false;
      const merchantId = String(payment.merchantId);
      if (await ledgerRepo.findByKey(merchantId, key, session)) return; // this file was already applied
      const settled = before + paid >= netAmount;
      const claimed = await Payment.updateOne(
        { _id: payment._id, settledAt: { $exists: false }, settledNet: before },
        { $set: { settledNet: before + paid, ...(settled ? { settledAt: new Date() } : {}) } },
        { session },
      );
      if (claimed.modifiedCount !== 1) return;
      await ledgerService.post(
        merchantId,
        [
          { account: 'bank', side: 'debit', amount: paid },
          { account: 'gateway_receivable', side: 'credit', amount: paid },
        ],
        { reference: String(payment._id), idempotencyKey: key, session },
      );
      done = true;
    });
    return done;
  } finally {
    await session.endSession();
  }
}

/**
 * Books a refund's negative settlement line: the payout shrinks by R, so gateway_receivable (negative since the
 * refund was processed) returns to zero and the bank is credited.
 * @param {{ _id: unknown, merchantId: unknown, paymentId: unknown, amount: number }} refund
 */
async function settleRefund(refund) {
  const session = await mongoose.startSession();
  try {
    let done = false;
    await withCountedTransaction(session, 'settle_refund', async () => {
      done = false;
      const claimed = await Refund.updateOne(
        { _id: refund._id, settledAt: { $exists: false } },
        { $set: { settledAt: new Date() } },
        { session },
      );
      if (claimed.modifiedCount !== 1) return;
      await ledgerService.post(
        String(refund.merchantId),
        [
          { account: 'gateway_receivable', side: 'debit', amount: refund.amount },
          { account: 'bank', side: 'credit', amount: refund.amount },
        ],
        {
          reference: String(refund.paymentId),
          idempotencyKey: `settle-refund:${refund._id}`,
          session,
        },
      );
      done = true;
    });
    return done;
  } finally {
    await session.endSession();
  }
}

/**
 * Books a lost dispute's negative settlement line: the gateway kept the money, so gateway_receivable (credited when the
 * dispute was lost) returns to zero and the bank is credited. Mirrors settleRefund (D71).
 * @param {{ _id: unknown, merchantId: unknown, paymentId: unknown, amount: number }} dispute
 */
async function settleDispute(dispute) {
  const session = await mongoose.startSession();
  try {
    let done = false;
    await withCountedTransaction(session, 'settle_dispute', async () => {
      done = false;
      const claimed = await Dispute.updateOne(
        { _id: dispute._id, status: 'lost', settledAt: { $exists: false } },
        { $set: { settledAt: new Date() } },
        { session },
      );
      if (claimed.modifiedCount !== 1) return;
      await ledgerService.post(
        String(dispute.merchantId),
        [
          { account: 'gateway_receivable', side: 'debit', amount: dispute.amount },
          { account: 'bank', side: 'credit', amount: dispute.amount },
        ],
        {
          reference: String(dispute.paymentId),
          idempotencyKey: `settle-dispute:${dispute._id}`,
          session,
        },
      );
      done = true;
    });
    return done;
  } finally {
    await session.endSession();
  }
}

/**
 * @typedef {{ gateway: string, date: string, exceptions: Record<string, number>, summary: { settled: number, alreadySettled: number, exceptions: Record<string, number> }, seen: Set<string>, seenOther: Set<string>, fileNet: number }} Run
 * @typedef {{ merchantId?: unknown, reason: 'missing_in_settlement' | 'missing_in_ledger' | 'duplicate_row' | 'amount_mismatch' | 'fee_mismatch' | 'bank_total_mismatch' | 'partial_settlement' | 'chargeback_unbooked', reference: string, expected?: number, actual?: number }} Problem
 */

/** Raises one exception for this run. @param {Run} run @param {Problem} problem */
const flag = (run, problem) =>
  raise(run.exceptions, { gateway: run.gateway, date: run.date, ...problem });

/** The merchant who owns this chargeback's payment, if we know it. @param {Run} run @param {Row} row */
const chargebackOwner = async (run, row) =>
  (
    await Payment.findOne({
      gateway: /** @type {never} */ (run.gateway),
      gatewayPaymentId: row.gatewayPaymentId,
    })
  )?.merchantId;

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

/** What is wrong with a refund line, or null when it matches a processed refund. @param {Row} row @param {{ _id: unknown, merchantId: unknown, amount: number, status: string } | null} refund @returns {Problem | null} */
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
async function otherRow(run, row, kind) {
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

/** What is wrong with a payment line, or null when it matches a settleable payment. @param {Row} row @param {{ _id: unknown, merchantId: unknown, amount: number, status: string } | null} payment @returns {Problem | null} */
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

/** Settles what the bank paid for a matched payment line (possibly partially). @param {Run} run @param {Row} row @param {NonNullable<Awaited<ReturnType<typeof Payment.findOne>>>} payment */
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
async function paymentRow(run, row) {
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
async function flagUnlisted(run) {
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

/**
 * Reconciles one gateway's settlement for `date` (which covers captures of the previous UTC day).
 * Matched rows are settled; everything else becomes an exception with a reason code. Safe to re-run.
 * @param {{ source: ReconSource, gateway: string, date: string }} input
 */
export async function reconcile({ source, gateway, date }) {
  const [file, bank] = await Promise.all([
    source.getSettlementFile({ gateway, date }),
    source.getBankStatement({ gateway, date }),
  ]);
  /** @type {Record<string, number>} */
  const exceptions = {};
  /** @type {Run} */
  const run = {
    gateway,
    date,
    exceptions,
    summary: { settled: 0, alreadySettled: 0, exceptions },
    seen: new Set(), // payment rows by gateway payment id
    seenOther: new Set(), // refund and chargeback rows by kind:reference
    fileNet: 0,
  };
  for (const row of file.rows) {
    const kind = row.kind ?? 'payment';
    if (kind === 'payment') await paymentRow(run, row);
    else await otherRow(run, row, kind);
  }
  await flagUnlisted(run);
  if (bank.amount !== run.fileNet)
    await flag(run, {
      reason: 'bank_total_mismatch',
      reference: bank.reference,
      expected: run.fileNet,
      actual: bank.amount,
    });
  return run.summary;
}

/** @param {string} merchantId @param {'open' | 'resolved'} status */
export const listExceptions = (merchantId, status) =>
  ReconException.find({ merchantId, status }).sort({ _id: -1 }).limit(200).lean();

/** @param {string} merchantId @param {string} id @param {string} [note] */
export async function resolveException(merchantId, id, note) {
  if (!mongoose.isValidObjectId(id)) return null;
  return ReconException.findOneAndUpdate(
    { _id: id, merchantId, status: 'open' },
    { $set: { status: 'resolved', note, resolvedAt: new Date() } },
    { new: true },
  ).lean();
}
