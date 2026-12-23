// Outbox row written in the same transaction as the state change; a dispatcher delivers it later (M7).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    type: { type: String, required: true },
    aggregateId: { type: String, required: true },
    // Trace of the request that produced the event; delivery attempts in the worker continue it.
    traceId: { type: String },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
    status: { type: String, enum: ['pending', 'delivered', 'dead', 'skipped'], default: 'pending' },
    lastError: { type: String },
    attempts: { type: Number, default: 0 },
    // Set by the worker that claims the row; only that worker may record the outcome (a stalled one is fenced out).
    claimToken: { type: String },
    nextAttemptAt: { type: Date, default: () => new Date() },
  },
  { timestamps: true },
);
schema.index({ status: 1, nextAttemptAt: 1 });
schema.index({ merchantId: 1, _id: -1 });
export const OutboxEvent = mongoose.model('OutboxEvent', schema);
