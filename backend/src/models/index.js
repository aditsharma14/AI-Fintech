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

/** Unique indexes are correctness (rules 4, 5), so wait for them before serving traffic. */
export async function ensureIndexes() {
  await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()));
}
