// Merchant: the tenant. Every other collection points back to it via merchantId (rule 7).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  { name: { type: String, required: true } },
  { timestamps: true },
);
export const Merchant = mongoose.model('Merchant', schema);
