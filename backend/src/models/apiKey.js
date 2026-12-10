// API key for server-to-server calls; only the SHA-256 hash is stored, the secret is shown once.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    name: { type: String, required: true },
    prefix: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true },
    revokedAt: { type: Date, default: null },
    // What this key may do (a subset of KEY_SCOPES); the role-based check still applies on top.
    scopes: { type: [String], default: [] },
    // Set when the key was rotated: it keeps working until then (the overlap window), then stops.
    expiresAt: { type: Date, default: null },
    replacedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);
export const ApiKey = mongoose.model('ApiKey', schema);
