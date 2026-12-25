// What every reconciliation step shares: the constants, the types, and raising or flagging an exception.
import { Payment } from '../../models/payment.js';
import { ReconException } from '../../models/reconException.js';

// Stryker disable ArithmeticOperator,ArrayDeclaration,StringLiteral: static: evaluated at module load, which the Stryker vitest runner does
// not reload per mutant; pinned by r11MutantPins.test.js (the day in ms and the three statuses as literals)
export const DAY_MS = 24 * 3600 * 1000;

export const SETTLEABLE = ['captured', 'partially_refunded', 'refunded'];
// Stryker restore ArithmeticOperator,ArrayDeclaration,StringLiteral

/**
 * @typedef {import('../../../mockgw/settlement.js').SettlementRow} Row
 * @typedef
 *   {{ getSettlementFile(i: { gateway: string, date: string }): Promise<{ rows: Row[] }>,
 *     getBankStatement(i: { gateway: string, date: string }): Promise<{ amount: number, reference: string }> }}
 *   ReconSource
 */

/**
 * Records one exception (idempotent) and counts it.
 * @param {Record<string, number>} counts
 * @param
 *   {{ merchantId?: unknown, gateway: string, date: string,
 *     reason: 'missing_in_settlement' | 'missing_in_ledger' | 'duplicate_row' | 'amount_mismatch' | 'fee_mismatch' |
 *       'bank_total_mismatch' | 'partial_settlement' | 'chargeback_unbooked' | 'capture_mismatch' | 'refund_mismatch' |
 *       'dispute_anomaly' | 'webhook_dead' | 'capture_after_manual_refund',
 *     reference: string, expected?: number, actual?: number }}
 *   ex
 */
async function raise(counts, ex) {
  await ReconException.updateOne(
    { gateway: ex.gateway, date: ex.date, reason: ex.reason, reference: ex.reference },
    { $setOnInsert: ex },
    { upsert: true },
  );
  counts[ex.reason] = (counts[ex.reason] ?? 0) + 1;
}

/** Raises one exception for this run. @param {Run} run @param {Problem} problem */
export function flag(run, problem) {
  return raise(run.exceptions, { gateway: run.gateway, date: run.date, ...problem });
}

/** The merchant who owns this chargeback's payment, if we know it. @param {Run} run @param {Row} row */
export async function chargebackOwner(run, row) {
  const payment = await Payment.findOne({
    gateway: /** @type {never} */ (run.gateway),
    gatewayPaymentId: row.gatewayPaymentId,
  });
  return payment?.merchantId;
}

/**
 * @typedef
 *   {{ gateway: string, date: string, exceptions: Record<string, number>, summary: { settled: number, alreadySettled: number,
 *     exceptions: Record<string, number> }, seen: Set<string>, seenOther: Set<string>, fileNet: number }}
 *   Run
 * @typedef
 *   {{ merchantId?: unknown,
 *     reason: 'missing_in_settlement' | 'missing_in_ledger' | 'duplicate_row' | 'amount_mismatch' | 'fee_mismatch' |
 *       'bank_total_mismatch' | 'partial_settlement' | 'chargeback_unbooked',
 *     reference: string, expected?: number, actual?: number }}
 *   Problem
 */
