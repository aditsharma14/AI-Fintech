// Three-way reconciliation: gateway settlement file vs our ledger vs the bank statement (D29).
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { computeFees } from '../lib/fees.js';
import * as ledgerService from './ledgerService.js';
import { Payment } from '../models/payment.js';
import { ReconException } from '../models/reconException.js';

const DAY_MS = 24 * 3600 * 1000;
const SETTLEABLE = ['captured', 'partially_refunded', 'refunded'];

/**
 * @typedef {{ gatewayPaymentId: string, reference: string, grossAmount: number, fee: number, gst: number, netAmount: number }} Row
 * @typedef {{ getSettlementFile(i: { gateway: string, date: string }): Promise<{ rows: Row[] }>, getBankStatement(i: { gateway: string, date: string }): Promise<{ amount: number, reference: string }> }} ReconSource
 */

/**
 * Records one exception (idempotent) and counts it.
 * @param {Record<string, number>} counts
 * @param {{ merchantId?: unknown, gateway: string, date: string, reason: 'missing_in_settlement' | 'missing_in_ledger' | 'duplicate_row' | 'amount_mismatch' | 'fee_mismatch' | 'bank_total_mismatch', reference: string, expected?: number, actual?: number }} ex
 */
async function raise(counts, ex) {
  await ReconException.updateOne(
    { gateway: ex.gateway, date: ex.date, reason: ex.reason, reference: ex.reference },
    { $setOnInsert: ex },
    { upsert: true },
  );
  counts[ex.reason] = (counts[ex.reason] ?? 0) + 1;
}

/** Books the payout for one payment exactly once: marks it settled and posts Dr bank / Cr gateway_receivable in one transaction. @param {{ _id: unknown, merchantId: unknown }} payment @param {number} net */
async function settle(payment, net) {
  const session = await mongoose.startSession();
  try {
    let done = false;
    await withCountedTransaction(session, 'settle', async () => {
      done = false;
      const claimed = await Payment.updateOne(
        { _id: payment._id, settledAt: { $exists: false } },
        { $set: { settledAt: new Date() } },
        { session },
      );
      if (claimed.modifiedCount !== 1) return;
      await ledgerService.post(
        String(payment.merchantId),
        [
          { account: 'bank', side: 'debit', amount: net },
          { account: 'gateway_receivable', side: 'credit', amount: net },
        ],
        { reference: String(payment._id), idempotencyKey: `settle:${payment._id}`, session },
      );
      done = true;
    });
    return done;
  } finally {
    await session.endSession();
  }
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
  const summary = { settled: 0, alreadySettled: 0, exceptions };
  const base = { gateway, date };
  const seen = new Set();
  let fileNet = 0;

  for (const row of file.rows) {
    if (seen.has(row.gatewayPaymentId)) {
      await raise(exceptions, {
        ...base,
        reason: 'duplicate_row',
        reference: row.reference,
        actual: row.grossAmount,
      });
      continue;
    }
    seen.add(row.gatewayPaymentId);
    fileNet += row.netAmount;
    const payment = await Payment.findOne({
      gateway: /** @type {never} */ (gateway),
      gatewayPaymentId: row.gatewayPaymentId,
    });
    const owner = payment?.merchantId;
    if (!payment || !SETTLEABLE.includes(payment.status)) {
      await raise(exceptions, {
        ...base,
        merchantId: owner,
        reason: 'missing_in_ledger',
        reference: row.reference,
        actual: row.grossAmount,
      });
      continue;
    }
    if (row.grossAmount !== payment.amount) {
      await raise(exceptions, {
        ...base,
        merchantId: owner,
        reason: 'amount_mismatch',
        reference: String(payment._id),
        expected: payment.amount,
        actual: row.grossAmount,
      });
      continue;
    }
    const { fee, gst } = computeFees(payment.amount);
    if (row.fee + row.gst !== fee + gst) {
      await raise(exceptions, {
        ...base,
        merchantId: owner,
        reason: 'fee_mismatch',
        reference: String(payment._id),
        expected: fee + gst,
        actual: row.fee + row.gst,
      });
      continue;
    }
    if (payment.settledAt) {
      summary.alreadySettled += 1;
      continue;
    }
    if (await settle(payment, payment.amount - fee - gst)) summary.settled += 1;
  }

  // Our side: captured in the window the file covers, but absent from it.
  const to = Date.parse(`${date}T00:00:00Z`);
  const ours = await Payment.find({
    gateway: /** @type {never} */ (gateway),
    settledAt: { $exists: false },
    history: {
      $elemMatch: { to: 'captured', at: { $gte: new Date(to - DAY_MS), $lt: new Date(to) } },
    },
  });
  for (const p of ours) {
    if (!seen.has(String(p.gatewayPaymentId)))
      await raise(exceptions, {
        ...base,
        merchantId: p.merchantId,
        reason: 'missing_in_settlement',
        reference: String(p._id),
        expected: p.amount,
      });
  }

  if (bank.amount !== fileNet)
    await raise(exceptions, {
      ...base,
      reason: 'bank_total_mismatch',
      reference: bank.reference,
      expected: fileNet,
      actual: bank.amount,
    });
  return summary;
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
