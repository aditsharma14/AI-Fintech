// reconcile() considers every captured, unsettled payment of a gateway, so what one test leaves behind would become an
// exception in another when the order changes (--sequence.shuffle). Call before each test that reconciles.
import { Payment } from '../../src/models/payment.js';
import { Refund } from '../../src/models/refund.js';
import { ReconException } from '../../src/models/reconException.js';

export async function resetReconciliationState() {
  await Payment.updateMany({ settledAt: { $exists: false } }, { $set: { settledAt: new Date() } });
  await Refund.updateMany({ settledAt: { $exists: false } }, { $set: { settledAt: new Date() } });
  await ReconException.deleteMany({});
}
