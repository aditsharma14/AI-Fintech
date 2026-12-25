// Demo handlers for orders, the team and invitations.
import { fail, find, notFound, ok, page } from '../http.js';
import { session, note } from './core.js';

/** @typedef {import('./core.js').Call} Call */

/** Where a mailed link points in the demo: the page itself, under the build's base path. @param {string} path */
const BASE = String(/** @type {any} */ (import.meta).env?.BASE_URL ?? '/').replace(/\/$/, '');

const demoLink = (/** @type {string} */ path) =>
  `${globalThis.location?.origin ?? ''}${BASE}${path}`;

/**
 * The demo has no mail: the "sent" message is kept where the forgot-password page can show it.
 * @param {string} to
 * @param {string} link
 * @param {string} path the in-app route, so the demo can open it without a reload (a reload would wipe the in-memory API)
 */
const mail = (to, link, path) => {
  const box = /** @type {any} */ (globalThis);
  box.__demoMailbox = [...(box.__demoMailbox ?? []), { to, link, path }];
};

const memberView = (/** @type {any} */ m) => ({
  id: m.id,
  email: m.email,
  role: m.role,
  createdAt: m.createdAt,
});

const inviteView = (/** @type {any} */ i) => ({
  id: i.id,
  email: i.email,
  role: i.role,
  expiresAt: i.expiresAt,
  createdAt: i.createdAt,
});

export const orders = {
  /** @param {Call} c */
  list: ({ db, query }) => page(db.orders, query),
  /** @param {Call} c */
  get: ({ db, m }) => {
    const o = find(db.orders, m[1]);
    return o ? ok(o) : notFound('Order');
  },
};

export const team = {
  /** @param {Call} c */
  list: ({ db }) =>
    ok({ members: db.members.map(memberView), invites: db.invites.map(inviteView) }),
  /** @param {Call} c */
  invite: ({ db, body }) => {
    const email = String(body.email).toLowerCase();
    if (db.members.some((/** @type {any} */ x) => x.email === email))
      return fail(409, 'ALREADY_MEMBER', 'That address is already on the team');
    db.invites = db.invites.filter((/** @type {any} */ i) => i.email !== email);
    const now = Date.now();
    const i = {
      id: db.nextId(),
      email,
      role: body.role,
      token: `invite-${db.nextId()}`,
      expiresAt: new Date(now + 7 * 86400_000).toISOString(),
      createdAt: new Date(now).toISOString(),
    };
    db.invites.unshift(i);
    note(db, 'team.invite', i.id, { before: null, after: { email, role: i.role } });
    return ok({ ...inviteView(i), token: i.token }, 201);
  },
  /** @param {Call} c */
  revokeInvite: ({ db, m }) => {
    const i = find(db.invites, m[1]);
    if (!i) return notFound('Invitation');
    db.invites = db.invites.filter((/** @type {any} */ x) => x.id !== i.id);
    return ok({ revoked: true });
  },
  /** @param {Call} c */
  setRole: ({ db, m, body }) => {
    const x = find(db.members, m[1]);
    if (!x) return notFound('Member');
    const owners = db.members.filter((/** @type {any} */ y) => y.role === 'owner');
    if (x.role === 'owner' && owners.length === 1 && body.role !== 'owner')
      return fail(409, 'LAST_OWNER', 'A team needs at least one owner');
    note(db, 'team.role', x.id, { before: { role: x.role }, after: { role: body.role } });
    x.role = body.role;
    return ok(memberView(x));
  },
  /** @param {Call} c */
  remove: ({ db, m }) => {
    const x = find(db.members, m[1]);
    if (!x) return notFound('Member');
    const owners = db.members.filter((/** @type {any} */ y) => y.role === 'owner');
    if (x.role === 'owner' && owners.length === 1)
      return fail(409, 'LAST_OWNER', 'A team needs at least one owner');
    db.members = db.members.filter((/** @type {any} */ y) => y.id !== x.id);
    note(db, 'team.remove', x.id, { before: { email: x.email }, after: null });
    return ok({ removed: true });
  },
};

const invalidInvite = () => fail(400, 'INVITE_INVALID', 'This invitation is not valid');

export const access = {
  /** @param {Call} c */
  lookup: ({ db, body }) => {
    const i = db.invites.find((/** @type {any} */ x) => x.token === body.token);
    return i
      ? ok({ email: i.email, role: i.role, businessName: 'Demo Merchant' })
      : invalidInvite();
  },
  /** @param {Call} c */
  accept: ({ db, body }) => {
    const i = db.invites.find((/** @type {any} */ x) => x.token === body.token);
    if (!i) return invalidInvite();
    db.invites = db.invites.filter((/** @type {any} */ x) => x.id !== i.id);
    const member = {
      id: db.nextId(),
      email: i.email,
      role: i.role,
      password: body.password,
      createdAt: new Date().toISOString(),
    };
    db.members.push(member);
    return ok(
      {
        accessToken: 'demo-access-token',
        user: {
          id: member.id,
          email: member.email,
          role: member.role,
          merchantId: db.user.merchantId,
        },
      },
      201,
    );
  },
  /** @param {Call} c */
  change: ({ db, body }) => {
    if (body.currentPassword !== db.password)
      return fail(422, 'INVALID_CURRENT_PASSWORD', 'The current password is not right');
    db.password = body.newPassword;
    return ok(session(db));
  },
  /** @param {Call} c */
  forgot: ({ db, body }) => {
    const email = String(body.email).toLowerCase();
    if (db.members.some((/** @type {any} */ x) => x.email === email)) {
      const token = `reset-${db.nextId()}`;
      db.resets.push(token);
      mail(email, demoLink(`/reset-password?token=${token}`), `/reset-password?token=${token}`);
    }
    return ok({ requested: true }, 202);
  },
  /** @param {Call} c */
  reset: ({ db, body }) => {
    if (!db.resets.includes(body.token))
      return fail(400, 'RESET_INVALID', 'This reset link is not valid');
    db.resets = db.resets.filter((/** @type {string} */ t) => t !== body.token);
    db.password = body.password;
    return ok({ reset: true });
  },
};
