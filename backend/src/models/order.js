// Order: what the customer is buying; payments are attempts to pay for it.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    amount: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isSafeInteger, message: 'amount must be integer paise' },
    },
    currency: { type: String, required: true, default: 'INR' },
    receipt: { type: String },
    status: { type: String, enum: ['created', 'paid'], default: 'created' },
  },
  { timestamps: true },
);
schema.index({ merchantId: 1, _id: -1 });
export const Order = mongoose.model('Order', schema);
