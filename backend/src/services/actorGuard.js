// Re-checks, inside the caller's transaction, that the credential behind a money or access change is still valid (D74).
import mongoose from 'mongoose';
import { AppError } from '../lib/errors.js';
import { ApiKey } from '../models/apiKey.js';
import { User } from '../models/user.js';

/**
 * @typedef
 * {{ merchantId: string, userId: string | null, kind: 'user' | 'apikey', role?: 'owner' | 'developer' | 'viewer', keyId?: string }} Actor
 */

const notActive = () =>
  new AppError(401, 'ACTOR_NOT_ACTIVE', 'This credential is no longer active; authenticate again');

/**
 * Authentication happened at the start of the request; revocation, expiry, demotion or removal may have happened since.
 * Reading inside the transaction pins the answer to the snapshot the change commits against, so a revoke that completed
 * before the change began is always seen.
 * @param {Actor} actor @param {import('mongoose').ClientSession} session
 */
export async function assertActorActive(actor, session) {
  if (actor.kind === 'apikey') {
    const id = actor.keyId;
    if (!id || !mongoose.isValidObjectId(id)) throw notActive();
    const key = await ApiKey.findOne({
      _id: id,
      merchantId: actor.merchantId,
      revokedAt: null,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    })
      .session(session)
      .lean();
    if (!key) throw notActive();
    return;
  }
  const id = actor.userId;
  if (!id || !mongoose.isValidObjectId(id)) throw notActive();
  const user = await User.findOne({
    _id: id,
    merchantId: actor.merchantId,
    ...(actor.role ? { role: actor.role } : {}),
  })
    .session(session)
    .lean();
  if (!user) throw notActive();
}
