// Stored result of a mutating request, keyed per merchant; the unique index decides who runs (rule 4).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    key: { type: String, required: true },
    requestHash: { type: String, required: true },
    state: { type: String, enum: ['in_progress', 'completed'], required: true },
    responseStatus: { type: Number },
    responseBody: { type: mongoose.Schema.Types.Mixed },
    createdAt: { type: Date, default: () => new Date(), expires: 24 * 3600 },
  },
  { versionKey: false },
);
schema.index({ merchantId: 1, key: 1 }, { unique: true });
export const IdempotencyKey = mongoose.model('IdempotencyKey', schema);
