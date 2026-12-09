// Durable record of an outbound gateway call: written in the same transaction as the thing it acts for, before the call (B2).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    type: { type: String, enum: ['create_payment', 'create_refund'], required: true },
    // The payment or refund id; it is also the reference the gateway knows the call by, so outcomes are found by it.
    aggregateId: { type: mongoose.Schema.Types.ObjectId, required: true },
    gateway: { type: String, required: true },
    // intent: stored, call may or may not have happened. sent: gateway accepted, effect not yet settled. unknown: ambiguous answer.
    status: {
      type: String,
      enum: ['intent', 'sent', 'unknown', 'confirmed', 'rejected'],
      required: true,
      default: 'intent',
    },
    attempts: { type: Number, required: true, default: 0 },
  },
  { timestamps: true, versionKey: false },
);
schema.index({ type: 1, aggregateId: 1 }, { unique: true });
schema.index({ status: 1, updatedAt: 1 });
export const GatewayCommand = mongoose.model('GatewayCommand', schema);
