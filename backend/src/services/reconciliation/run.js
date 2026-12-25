// One reconciliation run for a gateway and a day.
import { flag } from './shared.js';
import { otherRow, paymentRow, flagUnlisted } from './rows.js';

/** @typedef {import('./shared.js').ReconSource} ReconSource */
/** @typedef {import('./shared.js').Run} Run */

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
