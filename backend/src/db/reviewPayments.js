// Gives every refund-mismatch review its payment (older ones named only the refund), so refunds on that payment stop while one is open.
import mongoose from 'mongoose';
import { ReconException } from '../models/reconException.js';
import { Refund } from '../models/refund.js';

/**
 * Sets the payment on each refund_mismatch review that lacks one, taken from the refund it names; open and resolved alike (a resolved one
 * is looked at again when capacity comes back). Safe to run again. A review whose refund is gone is left as it is.
 * @returns {Promise<number>} how many reviews were updated
 */
export async function backfillReviewPayments() {
  const old = await ReconException.collection
    .find(
      { reason: 'refund_mismatch', paymentId: { $exists: false } },
      { projection: { reference: 1 } },
    )
    .toArray();
  let done = 0;
  for (const ex of old) {
    if (!mongoose.isValidObjectId(ex.reference)) continue;
    const refund = await Refund.collection.findOne(
      { _id: new mongoose.Types.ObjectId(String(ex.reference)) },
      { projection: { paymentId: 1 } },
    );
    if (!refund?.paymentId) continue;
    await ReconException.collection.updateOne(
      { _id: ex._id },
      { $set: { paymentId: refund.paymentId } },
    );
    done += 1;
  }
  return done;
}
