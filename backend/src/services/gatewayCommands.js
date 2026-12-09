// Gateway command log: intent before the call, outcome after, and a sync that repairs the log from the aggregates after a crash (B2).
import { GatewayCommand } from '../models/gatewayCommand.js';
import * as paymentRepo from '../repositories/paymentRepo.js';
import * as refundRepo from '../repositories/refundRepo.js';

const OPEN = /** @type {('intent' | 'sent' | 'unknown')[]} */ (['intent', 'sent', 'unknown']);

/**
 * Stores the intent in the caller's transaction, so the command exists exactly when the payment or refund it acts for does.
 * @param {import('mongoose').ClientSession} session
 * @param {{ type: 'create_payment' | 'create_refund', merchantId: string, aggregateId: string, gateway: string }} c
 */
export async function recordIntent(session, c) {
  await GatewayCommand.create([c], { session, ordered: true });
}

/**
 * Records what happened to the call. Terminal states are never overwritten; losing this write in a crash is safe
 * because syncCommands derives the same answer from the aggregate.
 * @param {'create_payment' | 'create_refund'} type @param {string} aggregateId
 * @param {'sent' | 'unknown' | 'confirmed' | 'rejected'} status
 */
export async function recordOutcome(type, aggregateId, status) {
  await GatewayCommand.updateOne(
    { type, aggregateId, status: { $in: OPEN } },
    { $set: { status }, $inc: { attempts: 1 } },
  );
}

/**
 * Brings open commands in line with the state of the payment or refund they act for (after the workers resolved them).
 * @param {{ limit?: number }} [opts]
 */
export async function syncCommands(opts = {}) {
  const summary = { checked: 0, updated: 0 };
  for (const cmd of await GatewayCommand.find({ status: { $in: OPEN } }).limit(opts.limit ?? 200)) {
    summary.checked += 1;
    const id = String(cmd.aggregateId);
    /** @type {'confirmed' | 'rejected' | 'unknown' | undefined} */
    let next;
    if (cmd.type === 'create_payment') {
      const p = await paymentRepo.findByIdAnyMerchant(id);
      if (p?.gatewayPaymentId) next = 'confirmed';
      else if (p?.status === 'failed') next = 'rejected';
    } else {
      const r = await refundRepo.findById(id);
      if (r?.status === 'processed') next = 'confirmed';
      else if (r?.status === 'failed') next = 'rejected';
      else if (r?.status === 'unknown' && cmd.status !== 'unknown') next = 'unknown';
    }
    if (next && next !== cmd.status) {
      await GatewayCommand.updateOne(
        { _id: cmd._id, status: { $in: OPEN } },
        { $set: { status: next } },
      );
      summary.updated += 1;
    }
  }
  return summary;
}
