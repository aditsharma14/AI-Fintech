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
      ],
      required: true,
    },
    reference: { type: String, required: true },
    expected: { type: Number },
    actual: { type: Number },
    status: { type: String, enum: ['open', 'resolved'], default: 'open' },
    note: { type: String },
    // What the human who resolved a hold decided (capture_mismatch, refund_mismatch); empty for the other reasons.
    outcome: { type: String },
    resolvedAt: { type: Date },
  },
  { timestamps: true },
);
// One exception per (gateway, day, reason, item): re-running a reconciliation never duplicates them.
schema.index({ gateway: 1, date: 1, reason: 1, reference: 1 }, { unique: true });
schema.index({ merchantId: 1, status: 1, _id: -1 });
export const ReconException = mongoose.model('ReconException', schema);
