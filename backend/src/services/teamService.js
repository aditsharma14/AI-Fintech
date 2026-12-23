// Team rules: invite developers and viewers, change roles, remove members. Owner-only; every change is audited.
import mongoose from 'mongoose';
import { conflict, notFound } from '../lib/errors.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { Invite } from '../models/invite.js';
import { Merchant } from '../models/merchant.js';
import { User } from '../models/user.js';
import * as authRepo from '../repositories/authRepo.js';
import { audited } from './auditService.js';

/** @typedef {import('./auditService.js').Actor} Actor */
export const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

/** @param {{ _id: unknown, email: string, role: string, createdAt?: Date }} u */
const memberView = (u) => ({
  id: String(u._id),
  email: u.email,
  role: u.role,
  createdAt: u.createdAt,
});
/** @param {{ _id: unknown, email: string, role: string, expiresAt: Date, createdAt?: Date }} i */
const inviteView = (i) => ({
  id: String(i._id),
  email: i.email,
  role: i.role,
  expiresAt: i.expiresAt,
  createdAt: i.createdAt,
});

/** @param {string} merchantId */
export async function listTeam(merchantId) {
  const [members, invites] = await Promise.all([
    User.find({ merchantId }).sort({ _id: 1 }).lean(),
    Invite.find({ merchantId, usedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } })
      .sort({ _id: -1 })
      .lean(),
  ]);
  return { members: members.map(memberView), invites: invites.map(inviteView) };
}

/** @param {Actor} actor @param {{ email: string, role: 'developer' | 'viewer' }} input */
export async function createInvite(actor, input) {
  const email = input.email.toLowerCase();
  const token = randomToken(32);
  const { doc, businessName } = await audited(actor, 'team_invite', async ({ session, record }) => {
    if (await User.exists({ email }).session(session))
      throw conflict('That address already has an account', 'EMAIL_TAKEN');
    // One live invitation per address: a new one replaces the old, which stops working.
    await Invite.updateMany(
      { merchantId: actor.merchantId, email, usedAt: null, revokedAt: null },
      { $set: { revokedAt: new Date() } },
      { session },
    );
    const [created] = await Invite.create(
      [
        {
          merchantId: actor.merchantId,
          email,
          role: input.role,
          tokenHash: sha256(token),
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
          invitedBy: /** @type {string} */ (actor.userId), // team:manage is never granted to an API key
        },
      ],
      { session },
    );
    await record({
      action: 'team.invite',
      target: { type: 'invite', id: String(created._id) },
      after: { email, role: input.role, expiresAt: created.expiresAt },
    });
    const merchant = await Merchant.findById(actor.merchantId).session(session).lean();
    return { doc: created, businessName: merchant?.name ?? 'your team' };
  });
  return { ...inviteView(doc), token, businessName };
}

/** @param {Actor} actor @param {string} id */
export async function revokeInvite(actor, id) {
  if (!mongoose.isValidObjectId(id)) throw notFound('Invitation not found');
  await audited(actor, 'team_invite_revoke', async ({ session, record }) => {
    const before = await Invite.findOneAndUpdate(
      { _id: id, merchantId: actor.merchantId, usedAt: null, revokedAt: null },
      { $set: { revokedAt: new Date() } },
      { session },
    );
    if (!before) throw notFound('Invitation not found');
    await record({
      action: 'team.invite_revoke',
      target: { type: 'invite', id },
      before: { email: before.email, role: before.role },
    });
  });
  return { revoked: true };
}

/**
 * Makes sure an owner is left, whatever runs at the same time: every change that could remove one first writes the
 * merchant row, so two such changes conflict and one retries against the other's result (no write skew).
 * @param {import('mongoose').ClientSession} session @param {string} merchantId @param {string} userId
 */
async function assertAnotherOwner(session, merchantId, userId) {
  await Merchant.updateOne({ _id: merchantId }, { $inc: { teamVersion: 1 } }, { session });
  const others = await User.countDocuments({
    merchantId,
    role: 'owner',
    _id: { $ne: userId },
  }).session(session);
  if (others === 0) throw conflict('A merchant must keep at least one owner', 'LAST_OWNER');
}

/** @param {Actor} actor @param {string} userId @param {'owner' | 'developer' | 'viewer'} role @param {number} accessTtlSeconds */
export async function changeRole(actor, userId, role, accessTtlSeconds) {
  if (!mongoose.isValidObjectId(userId)) throw notFound('Member not found');
  return audited(actor, 'team_role_change', async ({ session, record }) => {
    const user = await User.findOne({ _id: userId, merchantId: actor.merchantId }).session(session);
    if (!user) throw notFound('Member not found');
    const before = user.role;
    if (before === 'owner' && role !== 'owner')
      await assertAnotherOwner(session, actor.merchantId, userId);
    if (before !== role) {
      user.role = role;
      await user.save({ session });
      // Tokens carry the role; ending the sessions makes the new role apply at once.
      await authRepo.revokeUserSessions(userId, accessTtlSeconds, session);
    }
    await record({
      action: 'team.role_change',
      target: { type: 'user', id: userId },
      before: { role: before },
      after: { role },
    });
    return memberView(user);
  });
}

/** @param {Actor} actor @param {string} userId @param {number} accessTtlSeconds */
export async function removeMember(actor, userId, accessTtlSeconds) {
  if (!mongoose.isValidObjectId(userId)) throw notFound('Member not found');
  await audited(actor, 'team_remove', async ({ session, record }) => {
    const user = await User.findOne({ _id: userId, merchantId: actor.merchantId }).session(session);
    if (!user) throw notFound('Member not found');
    if (user.role === 'owner') await assertAnotherOwner(session, actor.merchantId, userId);
    await authRepo.revokeUserSessions(userId, accessTtlSeconds, session);
    await User.deleteOne({ _id: userId }, { session });
    await record({
      action: 'team.remove',
      target: { type: 'user', id: userId },
      before: { email: user.email, role: user.role },
    });
  });
  return { removed: true };
}
