// Fixed-window counters for rate limiting, in Mongo so every API replica shares them; TTL removes old windows.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    windowStart: { type: Date, required: true },
    count: { type: Number, required: true, default: 0 },
    expireAt: { type: Date, required: true },
  },
  { versionKey: false },
);
schema.index({ key: 1, windowStart: 1 }, { unique: true });
schema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
export const RateLimit = mongoose.model('RateLimit', schema);
