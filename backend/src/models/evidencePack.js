// A chargeback evidence pack: claims drafted by the AI from one payment's facts, edited by an operator, then exported once (A4).
import mongoose from 'mongoose';

const claim = new mongoose.Schema({ text: String, cites: [String] }, { _id: false });
const fact = new mongoose.Schema({ id: String, kind: String, text: String }, { _id: false });
const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    paymentId: { type: String, required: true },
    reason: { type: String, required: true },
    claims: { type: [claim], default: [] },
    facts: { type: [fact], default: [] },
    dropped: { type: Number, default: 0 },
    edited: { type: Boolean, default: false },
    // draft: the operator may still edit. exported: frozen, so what was sent to the gateway is what is on record.
    status: { type: String, enum: ['draft', 'exported'], default: 'draft' },
    exportedAt: { type: Date },
  },
  { timestamps: true },
);
schema.index({ merchantId: 1, _id: -1 });
export const EvidencePack = mongoose.model('EvidencePack', schema);
