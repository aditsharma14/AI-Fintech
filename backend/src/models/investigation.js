// An agent investigation of one stuck payment or refund: the grounded report and the action it only PROPOSES, until a human decides (A5).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    subjectType: { type: String, enum: ['payment', 'refund'], required: true },
    subjectId: { type: String, required: true },
    paymentId: { type: String, required: true },
    rootCause: { type: String, required: true },
    summary: { type: String, required: true },
    evidence: { type: [String], default: [] },
    proposal: {
      type: { action: String, targetId: String, reason: String },
      required: true,
      _id: false,
    },
    steps: { type: Number, required: true },
    trace: { type: [mongoose.Schema.Types.Mixed], default: [] },
    // proposed: waiting for a human. none: nothing to approve. approved/rejected: a human decided; approval records intent only,
    // the operator carries the action out through the normal endpoints (the agent has no write path).
    status: { type: String, enum: ['proposed', 'none', 'approved', 'rejected'], required: true },
    decidedBy: { type: mongoose.Schema.Types.ObjectId },
    decidedAt: { type: Date },
    note: { type: String },
  },
  { timestamps: true },
);
schema.index({ merchantId: 1, _id: -1 });
export const Investigation = mongoose.model('Investigation', schema);
