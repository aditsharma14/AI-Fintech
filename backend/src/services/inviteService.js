// The invitee's side: look an invitation up, then accept it by choosing a password. Same refusal for every bad token.
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { badRequest, conflict } from '../lib/errors.js';
import { isDuplicateKey } from '../lib/mongoErrors.js';
import { sha256 } from '../lib/crypto.js';
import { Invite } from '../models/invite.js';
import { Merchant } from '../models/merchant.js';
import { User } from '../models/user.js';
import * as authService from './authService.js';

const INVALID = () => badRequest('This invitation is not valid', 'INVITE_INVALID');
/** A live invitation: not used, not revoked, not expired. @param {string} token */
const live = (token) => ({
  tokenHash: sha256(token),
  usedAt: null,
  revokedAt: null,
  expiresAt: { $gt: new Date() },
});

/** @param {string} token */
export async function lookupInvite(token) {
  const invite = await Invite.findOne(live(token)).lean();
  if (!invite) throw INVALID();
  const merchant = await Merchant.findById(invite.merchantId).lean();
  return { email: invite.email, role: invite.role, businessName: merchant?.name ?? '' };
}

/** @param {import('../config.js').Config} config @param {{ token: string, password: string }} input */
export async function acceptInvite(config, { token, password }) {
  const passwordHash = await bcrypt.hash(password, config.BCRYPT_COST);
  const session = await mongoose.startSession();
  try {
    /** @type {Awaited<ReturnType<typeof User.create>>[number] | undefined} */
    let user;
    await withCountedTransaction(session, 'invite_accept', async () => {
      // Claiming and creating commit together: a taken address aborts the claim, so the link is not burned.
      const invite = await Invite.findOneAndUpdate(
        live(token),
        { $set: { usedAt: new Date() } },
        { session },
      );
      if (!invite) throw INVALID();
      [user] = await User.create(
        [{ merchantId: invite.merchantId, email: invite.email, passwordHash, role: invite.role }],
        { session },
      );
    });
    if (!user) throw INVALID();
    return await authService.startSession(config, user);
  } catch (err) {
    if (isDuplicateKey(err)) throw conflict('That address already has an account', 'EMAIL_TAKEN');
    throw err;
  } finally {
    await session.endSession();
  }
}
