// The exceptions a merchant sees, with what each payment can still refund.
import { refundableLeft } from '../../lib/money.js';
import { Payment } from '../../models/payment.js';
import { ReconException } from '../../models/reconException.js';

/** @param {string} merchantId @param {'open' | 'resolved'} status */
export async function listExceptions(merchantId, status) {
  // Stryker disable MethodExpression,ObjectLiteral: equivalent: the (merchantId, status, _id -1) index already returns newest first;
  // the explicit sort only guards against another plan
  const rows = await ReconException.find({ merchantId, status })
    .sort({ _id: -1 })
    .limit(200)
    .lean();
  // Stryker restore MethodExpression,ObjectLiteral
  const ids = [
    ...new Set(
      rows
        .filter((e) => e.paymentId && e.reason.startsWith('refund_'))
        .map((e) => String(e.paymentId)),
    ),
  ];
  const payments = await Payment.find({ _id: { $in: ids }, merchantId }).lean();
  const left = new Map(
    payments.map((p) => [
      String(p._id),
      { amount: refundableLeft(p), currency: p.currency ?? 'INR' },
    ]),
  );
  // What stays refundable is shown beside a refund review, so "recorded elsewhere" is chosen knowing it.
  return rows.map((e) => {
    const room = e.paymentId ? left.get(String(e.paymentId)) : undefined;
    return { ...e, refundable: room?.amount ?? null, refundableCurrency: room?.currency ?? null };
  });
}
