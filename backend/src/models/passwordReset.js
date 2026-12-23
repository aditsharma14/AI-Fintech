// A password reset request. Only the SHA-256 of the token is stored; it works once and expires quickly.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
export const PasswordReset = mongoose.model('PasswordReset', schema);
