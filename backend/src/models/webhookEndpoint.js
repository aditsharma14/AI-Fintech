// A merchant's configured webhook URL and signing secret (one endpoint per merchant keeps the scope small).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    url: { type: String, required: true },
    // Needed in plain form to sign each delivery; shown to the merchant only when created or rotated.
    secret: { type: String, required: true },
    // During a rotation the previous secret keeps signing next to the new one until this moment, so the merchant can switch without a gap.
    previousSecret: { type: String, default: null },
    previousSecretExpiresAt: { type: Date, default: null },
  },
  { timestamps: true },
);
export const WebhookEndpoint = mongoose.model('WebhookEndpoint', schema);
