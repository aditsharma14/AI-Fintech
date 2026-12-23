// Barrel that registers every Mongoose model and ensures their indexes exist.
import mongoose from 'mongoose';
import './merchant.js';
import './invite.js';
import './passwordReset.js';
import './user.js';
import './refreshToken.js';
import './revokedSession.js';
import './apiKey.js';
import './auditEntry.js';
import './account.js';
import './journalEntry.js';
import './order.js';
import './payment.js';
import './outboxEvent.js';
import './idempotencyKey.js';
import './refund.js';
import './dispute.js';
import './rateLimit.js';
import './reconException.js';
import './balanceSnapshot.js';
import './balanceDelta.js';
import './gatewayCommand.js';
import './investigation.js';
import './evidencePack.js';
import './webhookEvent.js';
import './webhookEndpoint.js';
import './webhookDelivery.js';

/**
 * Reset links were once many rows per account behind a plain userId index; they are now one row per account behind a unique one.
 * Keep each account's newest row and drop the plain index, so createIndexes can build the unique one. A no-op on a new database.
 */
async function upgradePasswordResetIndex() {
  const col = mongoose.models.PasswordReset.collection;
  const existing = await col.indexes().catch(() => []);
  if (!existing.some((i) => i.name === 'userId_1' && !i.unique)) return;
  const rows = await col.find({}, { projection: { userId: 1, updatedAt: 1 } }).toArray();
  /** @type {Map<string, { _id: import('mongodb').ObjectId, at: number }>} */
  const newest = new Map();
  for (const r of rows) {
    const key = String(r.userId);
    const at = new Date(r.updatedAt ?? 0).getTime();
    if (!newest.has(key) || at > (newest.get(key)?.at ?? 0)) newest.set(key, { _id: r._id, at });
  }
  const keep = [...newest.values()].map((v) => v._id);
  await col.deleteMany({ _id: { $nin: keep } });
  await col.dropIndex('userId_1');
}

/** Unique indexes are correctness (rules 4, 5), so wait for them before serving traffic. */
export async function ensureIndexes() {
  await upgradePasswordResetIndex();
  await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()));
}
