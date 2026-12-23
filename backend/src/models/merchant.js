// Merchant: the tenant. Every other collection points back to it via merchantId (rule 7).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    // Bumped by every change that could remove an owner, so two such changes cannot both succeed (write-skew guard).
    teamVersion: { type: Number, default: 0 },
  },
  { timestamps: true },
);
export const Merchant = mongoose.model('Merchant', schema);
