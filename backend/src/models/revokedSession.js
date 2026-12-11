// Sessions (refresh-token families) that were logged out or flagged as stolen; their access tokens stop working at once (D61).
import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  familyId: { type: String, required: true, unique: true },
  // An access token cannot outlive its TTL, so the entry is useless after that and Mongo's TTL monitor removes it.
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
});
export const RevokedSession = mongoose.model('RevokedSession', schema);
