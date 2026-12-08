// Raw inbound gateway webhook; UNIQUE(gateway, eventId) is what makes processing exactly-once in effect (rule 5).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    gateway: { type: String, required: true },
    eventId: { type: String, required: true },
    type: { type: String, required: true },
    rawBody: { type: String, required: true },
    gatewayPaymentId: { type: String },
    // Unknown until the payment is resolved (rule 7: set as soon as the event is tied to a merchant).
    merchantId: { type: mongoose.Schema.Types.ObjectId },
    status: {
      type: String,
      enum: ['received', 'processing', 'processed', 'deferred', 'ignored', 'dead'],
      default: 'received',
    },
    note: { type: String },
    attempts: { type: Number, default: 0 },
    nextRetryAt: { type: Date },
  },
  { timestamps: true },
);
schema.index({ gateway: 1, eventId: 1 }, { unique: true });
schema.index({ status: 1, nextRetryAt: 1 });
schema.index({ gatewayPaymentId: 1, status: 1 });
export const WebhookEvent = mongoose.model('WebhookEvent', schema);
