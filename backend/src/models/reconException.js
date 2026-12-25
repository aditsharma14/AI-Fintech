// A reconciliation exception: something the three-way match could not explain; stays open until a human resolves it.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    // Null when the item cannot be attributed to a merchant (e.g. a bank batch total or an unknown gateway payment).
    merchantId: { type: mongoose.Schema.Types.ObjectId },
    gateway: { type: String, required: true },
    date: { type: String, required: true },
    reason: {
      type: String,
      enum: [
        'missing_in_settlement',
        'missing_in_ledger',
        'duplicate_row',
        'amount_mismatch',
        'fee_mismatch',
        'bank_total_mismatch',
        'partial_settlement',
        'chargeback_unbooked',
        'capture_mismatch',
        'refund_mismatch',
        'dispute_anomaly',
        'webhook_dead',
        'capture_after_manual_refund',
        'refund_after_release',
        'refund_unknown',
        'refund_repeated',
      ],
      required: true,
    },
    reference: { type: String, required: true },
    // The payment a hold is about, when the reference is something else (a refund id): refunds on that payment stop while one is open.
    paymentId: { type: mongoose.Schema.Types.ObjectId },
    // The gateway's own id for the money it moved, when the event named one.
    gatewayRef: { type: String },
    expected: { type: Number },
    actual: { type: Number },
    // The currencies behind expected and actual, when they are money the gateway moved: a person must see both before booking it.
    expectedCurrency: { type: String },
    actualCurrency: { type: String },
    status: { type: String, enum: ['open', 'resolved'], default: 'open' },
    note: { type: String },
    // What the human who resolved a hold decided (capture_mismatch, refund_mismatch); empty for the other reasons.
    outcome: { type: String },
    resolvedAt: { type: Date },
    // Who closed it (an e-mail address, or the API key), so a later report that contradicts the answer can say whose answer it was.
    resolvedBy: { type: String },
    // Every distinct amount and currency the gateway reported for this item while it was open, oldest first: a person books one of them.
    reports: {
      type: [new mongoose.Schema({ amount: Number, currency: String, at: Date }, { _id: false })],
      default: undefined,
    },
    // Answers a person gave to this item before it was opened again for another report, so a later report is judged against all of them.
    earlier: {
      type: [
        new mongoose.Schema(
          {
            gatewayRef: String,
            actual: Number,
            actualCurrency: String,
            reports: {
              type: [new mongoose.Schema({ amount: Number, currency: String }, { _id: false })],
              default: undefined,
            },
            outcome: String,
            resolvedAt: Date,
            resolvedBy: String,
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
  },
  { timestamps: true },
);
// One exception per (gateway, day, reason, item): re-running a reconciliation never duplicates them.
schema.index({ gateway: 1, date: 1, reason: 1, reference: 1 }, { unique: true });
schema.index({ merchantId: 1, status: 1, _id: -1 });
export const ReconException = mongoose.model('ReconException', schema);
