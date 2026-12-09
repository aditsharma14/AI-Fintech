// Three-way reconciliation: gateway settlement file vs our ledger vs the bank statement (D29).
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { computeFees } from '../lib/fees.js';
import * as ledgerService from './ledgerService.js';
import { Payment } from '../models/payment.js';
import { Refund } from '../models/refund.js';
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
 * @param {{ merchantId?: unknown, gateway: string, date: string, reason: 'missing_in_settlement' | 'missing_in_ledger' | 'duplicate_row' | 'amount_mismatch' | 'fee_mismatch' | 'bank_total_mismatch' | 'partial_settlement' | 'chargeback_unbooked', reference: string, expected?: number, actual?: number }} ex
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
  const seen = new Set(); // payment rows by gateway payment id
  const seenOther = new Set(); // refund and chargeback rows by kind:reference
  let fileNet = 0;

  for (const row of file.rows) {
    const kind = row.kind ?? 'payment';
    if (kind !== 'payment') {
      const k = `${kind}:${row.reference}`;
      if (seenOther.has(k)) {
        await raise(exceptions, {
          ...base,
          reason: 'duplicate_row',
          reference: row.reference,
          actual: Math.abs(row.grossAmount),
        });
        continue;
      }
      seenOther.add(k);
      fileNet += row.paidNet ?? row.netAmount;
      if (kind === 'chargeback') {
        // The gateway took money back for a dispute we have no record of: a human must decide how to book it.
        const owner = (
          await Payment.findOne({
            gateway: /** @type {never} */ (gateway),
            gatewayPaymentId: row.gatewayPaymentId,
          })
        )?.merchantId;
        await raise(exceptions, {
          ...base,
          merchantId: owner,
          reason: 'chargeback_unbooked',
          reference: row.reference,
          actual: Math.abs(row.grossAmount),
        });
        continue;
      }
      const refund = mongoose.isValidObjectId(row.reference)
        ? await Refund.findById(row.reference)
        : null;
      if (!refund || refund.status !== 'processed') {
        await raise(exceptions, {
          ...base,
          merchantId: refund?.merchantId,
          reason: 'missing_in_ledger',
          reference: row.reference,
          actual: Math.abs(row.grossAmount),
        });
        continue;
      }
      if (-row.grossAmount !== refund.amount) {
        await raise(exceptions, {
          ...base,
          merchantId: refund.merchantId,
          reason: 'amount_mismatch',
          reference: String(refund._id),
          expected: refund.amount,
          actual: -row.grossAmount,
        });
        continue;
      }
      if (row.fee + row.gst !== 0) {
        await raise(exceptions, {
          ...base,
          merchantId: refund.merchantId,
          reason: 'fee_mismatch',
          reference: String(refund._id),
          expected: 0,
          actual: row.fee + row.gst,
        });
        continue;
      }
      if (refund.settledAt) summary.alreadySettled += 1;
      else if (await settleRefund(refund)) summary.settled += 1;
      continue;
    }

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
    fileNet += row.paidNet ?? row.netAmount;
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
    const netAmount = payment.amount - fee - gst;
    const remaining = netAmount - (payment.settledNet ?? 0);
    const paid = row.paidNet ?? remaining;
    if (paid > remaining || paid <= 0) {
      await raise(exceptions, {
        ...base,
        merchantId: owner,
        reason: 'amount_mismatch',
        reference: String(payment._id),
        expected: remaining,
        actual: paid,
      });
      continue;
    }
    if (await settle(payment, netAmount, paid, date)) summary.settled += 1;
    if (paid < remaining)
      await raise(exceptions, {
        ...base,
        merchantId: owner,
        reason: 'partial_settlement',
        reference: String(payment._id),
        expected: remaining,
        actual: paid,
      });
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

  // Refunds we processed in the window that the file does not list.
  const ourRefunds = await Refund.find({
    status: 'processed',
    settledAt: { $exists: false },
    updatedAt: { $gte: new Date(to - DAY_MS), $lt: new Date(to) },
  });
  for (const r of ourRefunds) {
    if (!seenOther.has(`refund:${r._id}`))
      await raise(exceptions, {
        ...base,
        merchantId: r.merchantId,
        reason: 'missing_in_settlement',
        reference: String(r._id),
        expected: r.amount,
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
