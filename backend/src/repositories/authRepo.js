// Persistence for merchants, users and refresh tokens; no business rules live here.
import { Merchant } from '../models/merchant.js';
import { User } from '../models/user.js';
import { RefreshToken } from '../models/refreshToken.js';
import { RevokedSession } from '../models/revokedSession.js';

/** @typedef {import('mongoose').ClientSession} Session */

/** @param {string} name @param {Session} session */
export async function createMerchant(name, session) {
  const [doc] = await Merchant.create([{ name }], { session });
  return doc;
}

/**
 * @param
 * {{merchantId: string | import('mongoose').Types.ObjectId, email: string, passwordHash: string, role: 'owner' | 'developer' | 'viewer'}}
 * data
 * @param {Session} session
 */
export async function createUser(data, session) {
  const [doc] = await User.create([data], { session });
  return doc;
}

/** @param {string} email */
export const findUserByEmail = (email) => User.findOne({ email: email.toLowerCase() });

/** @param {string} id */
export const findUserById = (id) => User.findById(id);

/**
 * @param
 * {{merchantId: string | import('mongoose').Types.ObjectId, userId: string | import('mongoose').Types.ObjectId, tokenHash: string,
 *     familyId: string, expiresAt: Date}}
 * data
 */
export const createRefreshToken = (data) => RefreshToken.create(data);

/** @param {string} tokenHash */
export const findRefreshToken = (tokenHash) => RefreshToken.findOne({ tokenHash });

/** Atomically claims a live token; a null result means it was already used, revoked or never existed. */
export function claimRefreshToken(/** @type {string} */ tokenHash) {
  return RefreshToken.findOneAndUpdate(
    { tokenHash, revokedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { revokedAt: new Date() } },
  );
}

/**
 * Kills the refresh chain and records the session as revoked so its access tokens are refused too.
 * @param {string} familyId @param {number} accessTtlSeconds how long an already-issued access token can still live
 */
export async function revokeFamily(familyId, accessTtlSeconds) {
  await RevokedSession.updateOne(
    { familyId },
    { $setOnInsert: { expiresAt: new Date(Date.now() + (accessTtlSeconds + 60) * 1000) } },
    { upsert: true },
  );
  await RefreshToken.updateMany({ familyId, revokedAt: null }, { $set: { revokedAt: new Date() } });
}

/**
 * Ends every session of a user, inside the caller's transaction (removal, role change, password change or reset).
 * @param {string} userId @param {number} accessTtlSeconds @param {Session} session
 */
export async function revokeUserSessions(userId, accessTtlSeconds, session) {
  const families = await RefreshToken.distinct('familyId', { userId }).session(session);
  for (const familyId of families) {
    await RevokedSession.updateOne(
      { familyId },
      { $setOnInsert: { expiresAt: new Date(Date.now() + (accessTtlSeconds + 60) * 1000) } },
      { upsert: true, session },
    );
  }
  await RefreshToken.updateMany(
    { userId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
    { session },
  );
}

/** @param {string} familyId */
export const isFamilyRevoked = async (familyId) =>
  (await RevokedSession.exists({ familyId })) !== null;
