// Refund request against a captured payment; `pending` reserves the amount until the gateway confirms, `unknown` means the gateway call's
// outcome is not known yet.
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
    // The gateway that named gatewayRefundId (its ids are only unique within one gateway); set together with it.
    gateway: { type: String },
    // Our own request ended because the gateway refund it produced was already booked as this refund: the money is counted once.
    duplicateOf: { type: mongoose.Schema.Types.ObjectId },
    // Set when the gateway reported this refund with another amount or currency: it leaves the resolver's queue until a human settles or
    // releases it.
    heldAt: { type: Date },
    // Refund of a capture we never applied to the payment (it was already failed/expired): the payment status stays terminal.
    orphan: { type: Boolean, default: false },
  },
  { timestamps: true },
);
schema.index({ merchantId: 1, paymentId: 1, _id: -1 });
// At most one auto-refund per payment: a redelivered or re-id'd capture can never refund twice (D69).
schema.index({ paymentId: 1 }, { unique: true, partialFilterExpression: { orphan: true } });
// One booking per gateway refund id (D92): whoever settles a refund (webhook, resolver or person), a second booking of the same id cannot
// be written.
schema.index(
  { merchantId: 1, gateway: 1, gatewayRefundId: 1 },
  { unique: true, partialFilterExpression: { gatewayRefundId: { $type: 'string' } } },
);
export const Refund = mongoose.model('Refund', schema);
