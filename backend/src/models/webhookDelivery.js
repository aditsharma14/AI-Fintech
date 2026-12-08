// One delivery attempt of an outbox event to a merchant endpoint; this is the visible delivery log.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    outboxEventId: { type: mongoose.Schema.Types.ObjectId, required: true },
    attempt: { type: Number, required: true },
    url: { type: String, required: true },
    ok: { type: Boolean, required: true },
    statusCode: { type: Number },
    error: { type: String },
    durationMs: { type: Number },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
schema.index({ merchantId: 1, outboxEventId: 1, attempt: 1 });
export const WebhookDelivery = mongoose.model('WebhookDelivery', schema);
