// A merchant's configured webhook URL and signing secret (one endpoint per merchant keeps the scope small).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    url: { type: String, required: true },
    // Needed in plain form to sign each delivery; shown to the merchant only when created or rotated.
    secret: { type: String, required: true },
  },
  { timestamps: true },
);
export const WebhookEndpoint = mongoose.model('WebhookEndpoint', schema);
