// User belonging to one merchant; email is globally unique to keep login unambiguous.
import mongoose from 'mongoose';

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['owner', 'developer', 'viewer'], required: true },
  },
  { timestamps: true },
);
export const User = mongoose.model('User', schema);
