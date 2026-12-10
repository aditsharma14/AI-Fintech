// Append-only record of an administrative action: who did what to which object, and what changed (never a secret).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    actor: {
      kind: { type: String, enum: ['user', 'apikey'], required: true },
      id: { type: String, required: true },
    },
    action: { type: String, required: true },
    target: { type: { type: String, required: true }, id: { type: String, required: true } },
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    traceId: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
export const AuditEntry = mongoose.model('AuditEntry', schema);
