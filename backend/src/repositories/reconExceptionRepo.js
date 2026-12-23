// Persistence for reconciliation exceptions raised by money paths (holds); one open exception per item, however often the item recurs.
import mongoose from 'mongoose';
import { ReconException } from '../models/reconException.js';

/** @typedef {'capture_mismatch' | 'refund_mismatch' | 'dispute_anomaly' | 'webhook_dead'} HoldReason */

/**
 * Opens an exception for an item, unless one is already open for it. The unique key includes the day, so an exception a human
 * resolved earlier today is reopened rather than silently kept resolved, and one open from another day is not duplicated.
 * @param {{ merchantId: unknown, gateway: string, reason: HoldReason, reference: string, expected?: number | null, actual?: number, note: string }} spec
 * @param {import('mongoose').ClientSession} session
 */
export async function openOnce(spec, session) {
  const { gateway, reason, reference } = spec;
  const merchantId = new mongoose.Types.ObjectId(String(spec.merchantId));
  if (
    await ReconException.exists({ merchantId, reason, reference, status: 'open' }).session(session)
  )
    return;
  const date = new Date().toISOString().slice(0, 10);
  await ReconException.updateOne(
    { gateway, date, reason, reference },
    {
      $set: { status: 'open', note: spec.note },
      $unset: { resolvedAt: '' },
      $setOnInsert: { merchantId, expected: spec.expected ?? undefined, actual: spec.actual },
    },
    { upsert: true, session },
  );
}

/** Is an exception of this reason open for the item? @param {unknown} merchantId @param {HoldReason} reason @param {string} reference @param {import('mongoose').ClientSession} [session] */
export const hasOpen = async (merchantId, reason, reference, session) =>
  Boolean(
    await ReconException.exists({
      merchantId: new mongoose.Types.ObjectId(String(merchantId)),
      reason,
      reference,
      status: 'open',
    }).session(session ?? null),
  );
