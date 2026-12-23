// The password reset link of an account. Only the SHA-256 of the token is stored; it works once and expires quickly.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    // One row per account: a new request overwrites the last (one live link), and two at once cannot both insert.
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
export const PasswordReset = mongoose.model('PasswordReset', schema);
