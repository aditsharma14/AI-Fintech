// Password change (signed in) and reset (by mailed link). Every change ends the user's other sessions.
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { withCountedTransaction } from '../db/transaction.js';
import { badRequest, unauthorized, unprocessable } from '../lib/errors.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { PasswordReset } from '../models/passwordReset.js';
import { User } from '../models/user.js';
import * as authRepo from '../repositories/authRepo.js';
import * as authService from './authService.js';

export const RESET_TTL_MS = 30 * 60 * 1000;
const RESET_INVALID = () => badRequest('This reset link is not valid', 'RESET_INVALID');

/**
 * Every outstanding reset link of the account stops working, inside the caller's transaction.
 * @param {unknown} userId
 * @param {import('mongoose').ClientSession} session
 */
const cancelResetLinks = (userId, session) =>
  PasswordReset.updateMany(
    { userId: new mongoose.Types.ObjectId(String(userId)), usedAt: null },
    { $set: { usedAt: new Date() } },
    { session },
  );

/**
 * Signed-in change: needs the current password, ends every session, and starts a fresh one for this device.
 * @param {import('../config.js').Config} config @param {string} userId @param {{ currentPassword: string, newPassword: string }} input
 */
export async function changePassword(config, userId, { currentPassword, newPassword }) {
  const user = await User.findById(userId);
  if (!user) throw unauthorized();
  if (!(await bcrypt.compare(currentPassword, user.passwordHash)))
    throw unprocessable('The current password is not right', 'INVALID_CURRENT_PASSWORD');
  const passwordHash = await bcrypt.hash(newPassword, config.BCRYPT_COST);
  const session = await mongoose.startSession();
  try {
    await withCountedTransaction(session, 'password_change', async () => {
      await User.updateOne({ _id: userId }, { $set: { passwordHash } }, { session });
      await cancelResetLinks(userId, session);
      await authRepo.revokeUserSessions(userId, config.ACCESS_TOKEN_TTL_SECONDS, session);
    });
  } finally {
    await session.endSession();
  }
  return authService.startSession(config, user);
}

/**
 * Starts a reset for an address. Returns the token and the user when the address has an account, null otherwise;
 * the caller answers identically either way.
 * @param {string} email
 */
export async function requestReset(email) {
  const token = randomToken(32);
  const user = await User.findOne({ email: email.toLowerCase() }).lean();
  if (!user) return null;
  // One row per account, replaced atomically: an older link stops working and two requests at once leave one live link.
  await PasswordReset.updateOne(
    { userId: user._id },
    {
      $set: {
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + RESET_TTL_MS),
        usedAt: null,
      },
    },
    { upsert: true },
  );
  return { token, email: user.email };
}

/** @param {import('../config.js').Config} config @param {{ token: string, password: string }} input */
export async function resetPassword(config, { token, password }) {
  const passwordHash = await bcrypt.hash(password, config.BCRYPT_COST);
  const session = await mongoose.startSession();
  try {
    await withCountedTransaction(session, 'password_reset', async () => {
      const claimed = await PasswordReset.findOneAndUpdate(
        { tokenHash: sha256(token), usedAt: null, expiresAt: { $gt: new Date() } },
        { $set: { usedAt: new Date() } },
        { session },
      );
      if (!claimed) throw RESET_INVALID();
      await User.updateOne({ _id: claimed.userId }, { $set: { passwordHash } }, { session });
      await cancelResetLinks(claimed.userId, session);
      await authRepo.revokeUserSessions(
        String(claimed.userId),
        config.ACCESS_TOKEN_TTL_SECONDS,
        session,
      );
    });
  } finally {
    await session.endSession();
  }
  return { reset: true };
}
