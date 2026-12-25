// Auth rules: register, login, refresh rotation with reuse detection, logout.
import { isDuplicateKey } from '../lib/mongoErrors.js';
import bcrypt from 'bcrypt';
import { withCountedTransaction } from '../db/transaction.js';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { conflict, unauthorized } from '../lib/errors.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import * as repo from '../repositories/authRepo.js';
import * as ledgerService from './ledgerService.js';

/** @typedef {import('../config.js').Config} Config */

/** `fid` is the refresh-token family (the session), so revoking the session can reject this token before it expires.
 * @param {Config} config @param {{ _id: unknown, merchantId: unknown, role: string }} user @param {string} familyId */
function signAccessToken(config, user, familyId) {
  return jwt.sign(
    { mid: String(user.merchantId), role: user.role, fid: familyId },
    config.JWT_SECRET,
    {
      subject: String(user._id),
      expiresIn: config.ACCESS_TOKEN_TTL_SECONDS,
      algorithm: 'HS256',
    },
  );
}

/**
 * @param {Config} config
 * @param {{ _id: string | import('mongoose').Types.ObjectId, merchantId: string | import('mongoose').Types.ObjectId, role: string }} user
 * @param {string} familyId
 */
async function issueTokens(config, user, familyId) {
  const refreshToken = randomToken();
  await repo.createRefreshToken({
    merchantId: user.merchantId,
    userId: user._id,
    tokenHash: sha256(refreshToken),
    familyId,
    expiresAt: new Date(Date.now() + config.REFRESH_TOKEN_TTL_SECONDS * 1000),
  });
  return { accessToken: signAccessToken(config, user, familyId), refreshToken };
}

/** @param {{ _id: unknown, email: string, role: string, merchantId: unknown }} user */
const publicUser = (user) => ({
  id: String(user._id),
  email: user.email,
  role: user.role,
  merchantId: String(user.merchantId),
});

/**
 * A fresh session for a user: access token, refresh token and the public user.
 * @param {Config} config
 * @param {Parameters<typeof issueTokens>[1] & { email: string }} user
 */
export async function startSession(config, user) {
  const tokens = await issueTokens(config, user, randomToken(16));
  return { ...tokens, user: publicUser(user) };
}

/** @param {Config} config @param {{ merchantName: string, email: string, password: string }} input */
export async function register(config, input) {
  const passwordHash = await bcrypt.hash(input.password, config.BCRYPT_COST);
  const session = await mongoose.startSession();
  try {
    /** @type {Awaited<ReturnType<typeof repo.createUser>> | undefined} */
    let user;
    await withCountedTransaction(session, 'register', async () => {
      const merchant = await repo.createMerchant(input.merchantName, session);
      await ledgerService.createChart(String(merchant._id), session);
      user = await repo.createUser(
        { merchantId: merchant._id, email: input.email, passwordHash, role: 'owner' },
        session,
      );
    });
    if (!user) throw new Error('registration produced no user');
    const tokens = await issueTokens(config, user, randomToken(16));
    return { ...tokens, user: publicUser(user) };
  } catch (err) {
    // 11000 = duplicate key: the unique email index is the source of truth, not a pre-check.
    if (isDuplicateKey(err)) {
      throw conflict('Email already registered', 'EMAIL_TAKEN');
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

/**
 * Hash of a random throwaway password at the configured cost, made once per cost: no real password ever matches it.
 * @type {Map<number, Promise<string>>}
 */
const dummyHashes = new Map();
/** @param {number} cost */
function dummyHash(cost) {
  let hash = dummyHashes.get(cost);
  if (!hash) {
    hash = bcrypt.hash(randomToken(), cost);
    dummyHashes.set(cost, hash);
  }
  return hash;
}

/** @param {Config} config @param {{ email: string, password: string }} input */
export async function login(config, input) {
  const user = await repo.findUserByEmail(input.email);
  // Same message AND same cost for unknown email and wrong password: skipping the compare would let response time
  // reveal which emails are registered.
  const hash = user ? user.passwordHash : await dummyHash(config.BCRYPT_COST);
  const valid = (await bcrypt.compare(input.password, hash)) && Boolean(user);
  if (!user || !valid) throw unauthorized('Invalid email or password');
  const tokens = await issueTokens(config, user, randomToken(16));
  return { ...tokens, user: publicUser(user) };
}

/** @param {Config} config @param {string | undefined} rawToken */
export async function refresh(config, rawToken) {
  if (!rawToken) throw unauthorized('Missing refresh token');
  const tokenHash = sha256(rawToken);
  const claimed =
    (await repo.claimRefreshToken(tokenHash)) ?? (await benignReuse(config, tokenHash));
  if (!claimed) {
    // A rotated token being presented again after the grace window means it may have been stolen: kill the whole family.
    const existing = await repo.findRefreshToken(tokenHash);
    if (existing) await repo.revokeFamily(existing.familyId, config.ACCESS_TOKEN_TTL_SECONDS);
    throw unauthorized('Invalid refresh token');
  }
  const user = await repo.findUserById(String(claimed.userId));
  if (!user) throw unauthorized('Invalid refresh token');
  const tokens = await issueTokens(config, user, claimed.familyId);
  return { ...tokens, user: publicUser(user) };
}

/**
 * A token rotated a moment ago whose family is still alive: the client never received the response (a navigation aborted it).
 * Returns the token record so the caller can issue the next token in the same family, or null when it is not such a case.
 * @param {Config} config @param {string} tokenHash
 */
async function benignReuse(config, tokenHash) {
  const existing = await repo.findRefreshToken(tokenHash);
  if (!existing?.revokedAt || existing.expiresAt <= new Date()) return null;
  const ageMs = Date.now() - existing.revokedAt.getTime();
  if (ageMs >= config.REFRESH_REUSE_GRACE_SECONDS * 1000) return null;
  return (await repo.isFamilyRevoked(existing.familyId)) ? null : existing;
}

/** @param {Config} config @param {string | undefined} rawToken */
export async function logout(config, rawToken) {
  if (!rawToken) return;
  const existing = await repo.findRefreshToken(sha256(rawToken));
  if (existing) await repo.revokeFamily(existing.familyId, config.ACCESS_TOKEN_TTL_SECONDS);
}

/** One indexed point read per authenticated request; this is what makes logout take effect immediately (D61).
 * @param {string} familyId */
export async function assertSessionActive(familyId) {
  if (await repo.isFamilyRevoked(familyId)) throw unauthorized('Session has ended');
}

/** @param {Config} config @param {string} token */
export function verifyAccessToken(config, token) {
  try {
    const payload = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof payload === 'string' || !payload.sub || typeof payload.fid !== 'string')
      throw new Error('bad payload');
    return {
      userId: payload.sub,
      merchantId: String(payload.mid),
      role: String(payload.role),
      familyId: payload.fid,
    };
  } catch {
    throw unauthorized('Invalid or expired access token');
  }
}
