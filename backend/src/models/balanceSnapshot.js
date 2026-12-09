// Running debit/credit totals per merchant and account, updated in the same transaction as every posting (D30).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    account: { type: String, required: true },
    debit: { type: Number, required: true, default: 0 },
    credit: { type: Number, required: true, default: 0 },
  },
  { versionKey: false },
);
schema.index({ merchantId: 1, account: 1 }, { unique: true });
export const BalanceSnapshot = mongoose.model('BalanceSnapshot', schema);
