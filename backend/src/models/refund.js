// Refund request against a captured payment; `pending` reserves the amount until the gateway confirms, `unknown` means the gateway call's outcome is not known yet.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    paymentId: { type: mongoose.Schema.Types.ObjectId, required: true },
    amount: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isSafeInteger, message: 'must be integer paise' },
    },
    // Set once reconciliation has booked this refund's negative settlement line (D36).
    settledAt: { type: Date },
    status: {
      type: String,
      enum: ['pending', 'unknown', 'processed', 'failed'],
      default: 'pending',
    },
    reason: { type: String },
    gatewayRefundId: { type: String },
    // Set when the gateway reported this refund with another amount or currency: it leaves the resolver's queue until a human settles or releases it.
    heldAt: { type: Date },
    // Refund of a capture we never applied to the payment (it was already failed/expired): the payment status stays terminal.
    orphan: { type: Boolean, default: false },
  },
  { timestamps: true },
);
schema.index({ merchantId: 1, paymentId: 1, _id: -1 });
// At most one auto-refund per payment: a redelivered or re-id'd capture can never refund twice (D69).
schema.index({ paymentId: 1 }, { unique: true, partialFilterExpression: { orphan: true } });
export const Refund = mongoose.model('Refund', schema);
