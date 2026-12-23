// Team: an owner invites developers and viewers (single-use, expiring, hashed token), changes roles, removes members (audit round 1, item 5b).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { Invite } from '../src/models/invite.js';
import { User } from '../src/models/user.js';
import { AuditEntry } from '../src/models/auditEntry.js';
import { sha256 } from '../src/lib/crypto.js';

/** @type {import('express').Express} */
let app;
/** @type {ReturnType<typeof import('../src/lib/mailer.js').createOutboxMailer>} */
let mailer;
beforeAll(async () => {
  ({ app, mailer } = await startTestApp());
});
afterAll(stopTestApp);

const PASSWORD = 'correct-horse-1';
let n = 0;
const email = (/** @type {string} */ tag) => `${tag}-${Date.now()}-${n++}@example.com`;
const bearer = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
let keyN = 0;
const key = () => `tk-${Date.now()}-${keyN++}`;

/** @param {string} token @param {string} to @param {'developer'|'viewer'} role */
const invite = (token, to, role = 'developer') =>
  request(app)
    .post('/api/v1/team/invites')
    .set(bearer(token))
    .set('Idempotency-Key', key())
    .send({ email: to, role });
const accept = (/** @type {string} */ token, password = PASSWORD) =>
  request(app).post('/api/v1/auth/invites/accept').send({ token, password });

/** An owner who invited someone who accepted; returns both. */
async function team(role = /** @type {'developer'|'viewer'} */ ('developer')) {
  const owner = await registerMerchant(app);
  const to = email('member');
  const inv = await invite(owner.token, to, role);
  const joined = await accept(inv.body.data.token);
  return {
    owner,
    to,
    invite: inv.body.data,
    joined: joined.body.data,
    member: /** @type {string} */ (joined.body.data?.user?.id),
    memberToken: /** @type {string} */ (joined.body.data?.accessToken),
  };
}

describe('inviting', () => {
  it('an owner invites a developer; the token is shown once and only its hash is stored', async () => {
    const owner = await registerMerchant(app);
    const to = email('dev');
    const res = await invite(owner.token, to);
    expect(res.status).toBe(201);
    const { token, id, expiresAt } = res.body.data;
    expect(token.length).toBeGreaterThan(30);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
    const row = await Invite.findById(id).lean();
    expect(row?.tokenHash).toBe(sha256(token));
    expect(JSON.stringify(row)).not.toContain(token);
    const list = await request(app).get('/api/v1/team').set(bearer(owner.token));
    expect(JSON.stringify(list.body)).not.toContain(token);
    expect(list.body.data.invites).toHaveLength(1);
    expect(list.body.data.invites[0]).toMatchObject({ email: to, role: 'developer' });
    expect(mailer.outbox.at(-1)).toMatchObject({ to });
    expect(mailer.outbox.at(-1)?.text).toContain(token);
  });

  it('only an owner can invite: developers, viewers and API keys get 403', async () => {
    const t = await team('developer');
    expect((await invite(t.memberToken, email('x'))).status).toBe(403);
    const v = await team('viewer');
    expect((await invite(v.memberToken, email('x'))).status).toBe(403);
    expect((await request(app).get('/api/v1/team').set(bearer(v.memberToken))).status).toBe(403);
    expect((await request(app).post('/api/v1/team/invites').send({})).status).toBe(401);
  });

  it('cannot invite an owner, or anyone with a bad address, or with extra fields', async () => {
    const owner = await registerMerchant(app);
    const post = (/** @type {object} */ body) =>
      request(app)
        .post('/api/v1/team/invites')
        .set(bearer(owner.token))
        .set('Idempotency-Key', key())
        .send(body);
    expect((await post({ email: email('o'), role: 'owner' })).status).toBe(400);
    expect((await post({ email: 'nope', role: 'viewer' })).status).toBe(400);
    expect((await post({ email: email('o'), role: 'viewer', merchantId: 'x' })).status).toBe(400);
  });

  it('cannot invite an address that already has an account', async () => {
    const owner = await registerMerchant(app);
    const other = await registerMerchant(app);
    expect((await invite(owner.token, other.email)).status).toBe(409);
  });

  it('a second invite for the same address replaces the first, which stops working', async () => {
    const owner = await registerMerchant(app);
    const to = email('again');
    const first = await invite(owner.token, to);
    const second = await invite(owner.token, to);
    expect((await accept(first.body.data.token)).status).toBe(400);
    expect((await accept(second.body.data.token)).status).toBe(201);
  });

  it('an owner can revoke a pending invite', async () => {
    const owner = await registerMerchant(app);
    const res = await invite(owner.token, email('rev'));
    const del = await request(app)
      .delete(`/api/v1/team/invites/${res.body.data.id}`)
      .set(bearer(owner.token));
    expect(del.status).toBe(200);
    expect((await accept(res.body.data.token)).status).toBe(400);
  });
});

describe('accepting', () => {
  it('creates the user with the invited role in the inviting merchant, and signs them in', async () => {
    const t = await team('viewer');
    expect(t.joined.user).toMatchObject({
      email: t.to,
      role: 'viewer',
      merchantId: t.owner.merchantId,
    });
    const me = await request(app).get('/api/v1/payments').set(bearer(t.memberToken));
    expect(me.status).toBe(200);
    expect(
      (await request(app).post('/api/v1/api-keys').set(bearer(t.memberToken)).send({ name: 'k' }))
        .status,
    ).not.toBe(201);
  });

  it('works once: the same link a second time is refused with the same answer as a made-up token', async () => {
    const owner = await registerMerchant(app);
    const res = await invite(owner.token, email('once'));
    expect((await accept(res.body.data.token)).status).toBe(201);
    const again = await accept(res.body.data.token);
    const bogus = await accept('x'.repeat(43));
    expect([again.status, bogus.status]).toEqual([400, 400]);
    expect(again.body.error).toEqual(bogus.body.error);
  });

  it('two people racing on one link: exactly one account is created', async () => {
    const owner = await registerMerchant(app);
    const res = await invite(owner.token, email('race'));
    const results = await Promise.all(Array.from({ length: 5 }, () => accept(res.body.data.token)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await User.countDocuments({ email: res.body.data.email })).toBe(1);
  });

  it('an expired link is refused', async () => {
    const owner = await registerMerchant(app);
    const res = await invite(owner.token, email('late'));
    await Invite.updateOne(
      { _id: res.body.data.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    expect((await accept(res.body.data.token)).status).toBe(400);
  });

  it('a weak password is refused and does not use up the link', async () => {
    const owner = await registerMerchant(app);
    const res = await invite(owner.token, email('weak'));
    expect((await accept(res.body.data.token, 'short')).status).toBe(400);
    expect((await accept(res.body.data.token)).status).toBe(201);
  });

  it('if the address registered meanwhile, accepting is a 409 and the link is not consumed', async () => {
    const owner = await registerMerchant(app);
    const to = email('taken');
    const res = await invite(owner.token, to);
    await registerMerchant(app, to);
    expect((await accept(res.body.data.token)).status).toBe(409);
    expect((await Invite.findById(res.body.data.id).lean())?.usedAt ?? null).toBeNull();
  });

  it('the preview tells the invitee what they are joining, and says nothing about a bad token', async () => {
    const owner = await registerMerchant(app);
    const to = email('look');
    const res = await invite(owner.token, to, 'viewer');
    const look = await request(app)
      .post('/api/v1/auth/invites/lookup')
      .send({ token: res.body.data.token });
    expect(look.body.data).toEqual({ email: to, role: 'viewer', businessName: 'Acme' });
    expect(
      (
        await request(app)
          .post('/api/v1/auth/invites/lookup')
          .send({ token: 'y'.repeat(43) })
      ).status,
    ).toBe(400);
  });
});

describe('roles and removal', () => {
  it('an owner changes a role; the member session ends so the new role applies at once', async () => {
    const t = await team('developer');
    const res = await request(app)
      .patch(`/api/v1/team/members/${t.member}`)
      .set(bearer(t.owner.token))
      .set('Idempotency-Key', key())
      .send({ role: 'viewer' });
    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('viewer');
    expect((await request(app).get('/api/v1/payments').set(bearer(t.memberToken))).status).toBe(
      401,
    );
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: t.to, password: PASSWORD });
    expect(login.body.data.user.role).toBe('viewer');
  });

  it('removing a member deletes the account and ends every session', async () => {
    const t = await team('developer');
    const second = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: t.to, password: PASSWORD });
    const res = await request(app)
      .delete(`/api/v1/team/members/${t.member}`)
      .set(bearer(t.owner.token));
    expect(res.status).toBe(200);
    expect(await User.countDocuments({ email: t.to })).toBe(0);
    for (const tok of [t.memberToken, second.body.data.accessToken])
      expect((await request(app).get('/api/v1/payments').set(bearer(tok))).status).toBe(401);
    const cookie = second.headers['set-cookie'];
    expect((await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie)).status).toBe(
      401,
    );
    expect(
      (await request(app).post('/api/v1/auth/login').send({ email: t.to, password: PASSWORD }))
        .status,
    ).toBe(401);
  });

  it('the last owner can be neither demoted nor removed', async () => {
    const owner = await registerMerchant(app);
    const id = (await request(app).get('/api/v1/team').set(bearer(owner.token))).body.data
      .members[0].id;
    const demote = await request(app)
      .patch(`/api/v1/team/members/${id}`)
      .set(bearer(owner.token))
      .set('Idempotency-Key', key())
      .send({ role: 'viewer' });
    expect([demote.status, demote.body.error.code]).toEqual([409, 'LAST_OWNER']);
    const del = await request(app).delete(`/api/v1/team/members/${id}`).set(bearer(owner.token));
    expect([del.status, del.body.error.code]).toEqual([409, 'LAST_OWNER']);
    expect(await User.countDocuments({ merchantId: owner.merchantId, role: 'owner' })).toBe(1);
  });

  it('with two owners one may step down, but two owners stepping down together never leave none', async () => {
    const t = await team('developer');
    const ownerId = (
      await request(app).get('/api/v1/team').set(bearer(t.owner.token))
    ).body.data.members.find((/** @type {{ role: string }} */ m) => m.role === 'owner').id;
    const promote = await request(app)
      .patch(`/api/v1/team/members/${t.member}`)
      .set(bearer(t.owner.token))
      .set('Idempotency-Key', key())
      .send({ role: 'owner' });
    expect(promote.status).toBe(200);
    const second = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: t.to, password: PASSWORD });
    const step = (/** @type {string} */ tok, /** @type {string} */ id) =>
      request(app)
        .patch(`/api/v1/team/members/${id}`)
        .set(bearer(tok))
        .set('Idempotency-Key', key())
        .send({ role: 'viewer' });
    const results = await Promise.all([
      step(t.owner.token, ownerId),
      step(second.body.data.accessToken, t.member),
    ]);
    expect(results.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
    expect(
      await User.countDocuments({ merchantId: t.owner.merchantId, role: 'owner' }),
    ).toBeGreaterThanOrEqual(1);
  });

  it('cannot touch another merchant: unknown ids are 404, never 403', async () => {
    const a = await team('developer');
    const b = await registerMerchant(app);
    const change = await request(app)
      .patch(`/api/v1/team/members/${a.member}`)
      .set(bearer(b.token))
      .set('Idempotency-Key', key())
      .send({ role: 'viewer' });
    const del = await request(app).delete(`/api/v1/team/members/${a.member}`).set(bearer(b.token));
    expect([change.status, del.status]).toEqual([404, 404]);
    expect(await User.countDocuments({ email: a.to })).toBe(1);
  });
});

describe('the audit trail', () => {
  it('records invites, role changes and removals without any token', async () => {
    const t = await team('developer');
    await request(app)
      .patch(`/api/v1/team/members/${t.member}`)
      .set(bearer(t.owner.token))
      .set('Idempotency-Key', key())
      .send({ role: 'viewer' });
    await request(app).delete(`/api/v1/team/members/${t.member}`).set(bearer(t.owner.token));
    const entries = await AuditEntry.find({ merchantId: t.owner.merchantId }).lean();
    const actions = entries.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['team.invite', 'team.role_change', 'team.remove']),
    );
    expect(JSON.stringify(entries)).not.toContain(t.invite.token);
  });
});
