// Append-only per-entry balance deltas: the hot posting path only inserts these; the checkpoint folds them into snapshots (D34).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    entryId: { type: mongoose.Schema.Types.ObjectId, required: true },
    lines: [
      {
        _id: false,
        account: { type: String, required: true },
        debit: { type: Number, required: true, default: 0 },
        credit: { type: Number, required: true, default: 0 },
      },
    ],
    folded: { type: Boolean, required: true, default: false },
    // Folded deltas are history only (the journal is the truth), so Mongo may expire them after a day.
    foldedAt: { type: Date },
  },
  { versionKey: false },
);
schema.index({ entryId: 1 }, { unique: true });
schema.index({ merchantId: 1 }, { partialFilterExpression: { folded: false } });
schema.index({ foldedAt: 1 }, { expireAfterSeconds: 86400 });
export const BalanceDelta = mongoose.model('BalanceDelta', schema);
