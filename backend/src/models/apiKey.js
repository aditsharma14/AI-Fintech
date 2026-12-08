// API key for server-to-server calls; only the SHA-256 hash is stored, the secret is shown once.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    name: { type: String, required: true },
    prefix: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
export const ApiKey = mongoose.model('ApiKey', schema);
