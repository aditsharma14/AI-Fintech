// Builds the unique "one booking per gateway refund id" index safely: names every existing duplicate first and never deletes a row (D92).
import { Refund } from '../models/refund.js';
import { Payment } from '../models/payment.js';
import { logger } from '../lib/logger.js';

/** Older refunds recorded the gateway's id without the gateway; take it from their payment so ids are compared within one gateway. */
async function backfillGateway() {
  const old = await Refund.collection
    .find(
      { gatewayRefundId: { $type: 'string' }, gateway: { $exists: false } },
      { projection: { paymentId: 1 } },
    )
    .toArray();
  for (const r of old) {
    const p = await Payment.findById(r.paymentId, { gateway: 1 }).lean();
    if (p?.gateway)
      await Refund.collection.updateOne({ _id: r._id }, { $set: { gateway: p.gateway } });
  }
}

/**
 * @returns {Promise<Array<{ merchantId: string, gateway: string | null, gatewayRefundId: string, count: number, refundIds: string[] }>>}
 */
async function findDuplicates() {
  const groups = await Refund.aggregate([
    { $match: { gatewayRefundId: { $type: 'string' } } },
    {
      $group: {
        _id: {
          merchantId: '$merchantId',
          gateway: '$gateway',
          gatewayRefundId: '$gatewayRefundId',
        },
        ids: { $push: '$_id' },
        count: { $sum: 1 },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);
  return groups.map((g) => ({
    merchantId: String(g._id.merchantId),
    gateway: g._id.gateway ?? null,
    gatewayRefundId: g._id.gatewayRefundId,
    count: g.count,
    refundIds: g.ids.map(String),
  }));
}

/**
 * Backfills the gateway on old refunds, reports (never deletes) refunds that already share a gateway id, and builds the unique index only
 * when there are none.
 * The application check in applyRefundProcessed holds either way; the index is the second wall.
 * @returns {Promise<{ built: boolean, duplicates: Awaited<ReturnType<typeof findDuplicates>> }>}
 */
export async function upgradeRefundIdIndex() {
  await backfillGateway();
  const duplicates = await findDuplicates();
  if (duplicates.length > 0) {
    logger.error(
      { duplicates },
      'refunds share a gateway refund id: the unique index is NOT built; fix them by hand (nothing was deleted)',
    );
    // The other refund indexes come first in the schema, so they are built before the unique one is refused.
    await Refund.createIndexes().catch(() => undefined);
    return { built: false, duplicates };
  }
  await Refund.createIndexes();
  return { built: true, duplicates };
}
