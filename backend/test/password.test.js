// Password change and reset: same answer for known and unknown emails, single-use hashed tokens, sessions end (audit round 1, item 5c).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { PasswordReset } from '../src/models/passwordReset.js';
import { sha256 } from '../src/lib/crypto.js';

/** @type {import('express').Express} */
let app;
/** @type {ReturnType<typeof import('../src/lib/mailer.js').createOutboxMailer>} */
let mailer;
beforeAll(async () => {
  ({ app, mailer } = await startTestApp());
});
afterAll(stopTestApp);

const OLD = 'correct-horse-1';
const NEW = 'battery-staple-9';
const bearer = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
let n = 0;
const change = (/** @type {string} */ token, /** @type {object} */ body) =>
  request(app)
    .post('/api/v1/auth/password/change')
    .set(bearer(token))
    .set('Idempotency-Key', `pw-${Date.now()}-${n++}`)
    .send(body);
const forgot = (/** @type {string} */ email) =>
  request(app).post('/api/v1/auth/password/forgot').send({ email });
const reset = (/** @type {string} */ token, password = NEW) =>
  request(app).post('/api/v1/auth/password/reset').send({ token, password });
const login = (/** @type {string} */ email, password = OLD) =>
  request(app).post('/api/v1/auth/login').send({ email, password });
/** The reset token from the last mail sent to this address. @param {string} to */
const tokenFromMail = (to) => {
  const mail = [...mailer.outbox].reverse().find((m) => m.to === to);
  return /token=([\w-]+)/.exec(mail?.text ?? '')?.[1] ?? '';
};

describe('changing your password', () => {
  it('needs the current password, then ends the other sessions and keeps this one', async () => {
    const m = await registerMerchant(app);
    const other = await login(m.email);
    const res = await change(m.token, { currentPassword: OLD, newPassword: NEW });
    expect(res.status).toBe(200);
    expect(
      (await request(app).get('/api/v1/payments').set(bearer(res.body.data.accessToken))).status,
    ).toBe(200);
    for (const old of [m.token, other.body.data.accessToken])
      expect((await request(app).get('/api/v1/payments').set(bearer(old))).status).toBe(401);
    expect((await login(m.email, OLD)).status).toBe(401);
    expect((await login(m.email, NEW)).status).toBe(200);
  });

  it('a wrong current password changes nothing', async () => {
    const m = await registerMerchant(app);
    const res = await change(m.token, { currentPassword: 'not-it-at-all', newPassword: NEW });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INVALID_CURRENT_PASSWORD');
    expect((await login(m.email, OLD)).status).toBe(200);
  });

  it('refuses a weak or unchanged new password and unknown fields', async () => {
    const m = await registerMerchant(app);
    expect((await change(m.token, { currentPassword: OLD, newPassword: 'short' })).status).toBe(
      400,
    );
    expect((await change(m.token, { currentPassword: OLD, newPassword: OLD })).status).toBe(400);
    expect(
      (await change(m.token, { currentPassword: OLD, newPassword: NEW, email: 'x@y.co' })).status,
    ).toBe(400);
  });

  it('needs a login', async () => {
    expect((await request(app).post('/api/v1/auth/password/change').send({})).status).toBe(401);
  });
});

describe('forgot password', () => {
  it('answers the same for a known and an unknown address', async () => {
    const m = await registerMerchant(app);
    const known = await forgot(m.email);
    const unknown = await forgot(`nobody-${Date.now()}@example.com`);
    expect([known.status, unknown.status]).toEqual([202, 202]);
    expect(known.body).toEqual(unknown.body);
  });

  it('mails a link only to a real account, and stores only the hash of its token', async () => {
    const m = await registerMerchant(app);
    const ghost = `ghost-${Date.now()}@example.com`;
    const before = mailer.outbox.length;
    await forgot(ghost);
    expect(mailer.outbox.length).toBe(before);
    await forgot(m.email);
    expect(mailer.outbox.length).toBe(before + 1);
    const token = tokenFromMail(m.email);
    expect(token.length).toBeGreaterThan(30);
    const row = await PasswordReset.findOne({ tokenHash: sha256(token) }).lean();
    expect(row).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it('rejects a malformed address like any other input', async () => {
    expect((await forgot('not-an-email')).status).toBe(400);
  });
});

describe('resetting with the link', () => {
  async function requested() {
    const m = await registerMerchant(app);
    await forgot(m.email);
    return { ...m, token: tokenFromMail(m.email), session: m.token };
  }

  it('sets the new password and ends every session', async () => {
    const m = await requested();
    const res = await reset(m.token);
    expect(res.status).toBe(200);
    expect((await request(app).get('/api/v1/payments').set(bearer(m.session))).status).toBe(401);
    expect((await login(m.email, OLD)).status).toBe(401);
    expect((await login(m.email, NEW)).status).toBe(200);
  });

  it('works once', async () => {
    const m = await requested();
    expect((await reset(m.token)).status).toBe(200);
    const again = await reset(m.token, 'another-pass-77');
    expect(again.status).toBe(400);
    expect((await login(m.email, NEW)).status).toBe(200);
  });

  it('a newer request cancels the older link', async () => {
    const m = await requested();
    await forgot(m.email);
    const second = tokenFromMail(m.email);
    expect((await reset(m.token)).status).toBe(400);
    expect((await reset(second)).status).toBe(200);
  });

  it('an expired link is refused, with the same answer as a made-up one', async () => {
    const m = await requested();
    await PasswordReset.updateOne(
      { tokenHash: sha256(m.token) },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    const late = await reset(m.token);
    const bogus = await reset('z'.repeat(43));
    expect([late.status, bogus.status]).toEqual([400, 400]);
    expect(late.body.error).toEqual(bogus.body.error);
  });

  it('a weak password is refused and does not use up the link', async () => {
    const m = await requested();
    expect((await reset(m.token, 'short')).status).toBe(400);
    expect((await reset(m.token)).status).toBe(200);
  });

  it('two people racing on one link: exactly one reset happens', async () => {
    const m = await requested();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => reset(m.token, `race-pass-${i}-xx`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });
});
