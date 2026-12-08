// Ledger account (chart of accounts), one set per merchant; balances are derived, never stored here.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    code: { type: String, required: true },
    type: { type: String, enum: ['asset', 'liability', 'expense'], required: true },
    normalSide: { type: String, enum: ['debit', 'credit'], required: true },
    currency: { type: String, required: true, default: 'INR' },
  },
  { timestamps: true },
);
schema.index({ merchantId: 1, code: 1 }, { unique: true });
export const Account = mongoose.model('Account', schema);
