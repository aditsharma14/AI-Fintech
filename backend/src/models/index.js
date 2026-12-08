// Barrel that registers every Mongoose model and ensures their indexes exist.
import mongoose from 'mongoose';
import './merchant.js';
import './user.js';
import './refreshToken.js';
import './apiKey.js';

/** Unique indexes are correctness (rules 4, 5), so wait for them before serving traffic. */
export async function ensureIndexes() {
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
}
