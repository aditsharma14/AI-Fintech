// A cardholder dispute (chargeback) on one captured payment: opened -> won | lost, never reopened (D71).
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    paymentId: { type: mongoose.Schema.Types.ObjectId, required: true },
    gateway: { type: String, required: true },
    // The gateway's id for the dispute; also the `reference` of its chargeback line in the settlement file.
    gatewayDisputeId: { type: String, required: true },
    amount: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isSafeInteger, message: 'must be integer paise' },
    },
    status: { type: String, enum: ['opened', 'won', 'lost'], required: true, default: 'opened' },
    // Opened on money already promised to refunds: a gateway fact we must book, but a human should look.
    overcommitted: { type: Boolean, default: false },
    closedAt: { type: Date },
    // Set once reconciliation has booked the lost dispute's negative settlement line.
    settledAt: { type: Date },
  },
  { timestamps: true },
);
schema.index({ gateway: 1, gatewayDisputeId: 1 }, { unique: true });
schema.index({ merchantId: 1, paymentId: 1 });
export const Dispute = mongoose.model('Dispute', schema);
