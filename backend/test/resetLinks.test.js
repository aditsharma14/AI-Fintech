// Reset links: a password change or a reset cancels every outstanding link in the same transaction, and two requests at once leave one live link (audit round 2, item 8).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { PasswordReset } from '../src/models/passwordReset.js';
import { User } from '../src/models/user.js';

/** @type {import('express').Express} */
let app;
/** @type {ReturnType<typeof import('../src/lib/mailer.js').createOutboxMailer>} */
let mailer;
beforeAll(async () => {
  ({ app, mailer } = await startTestApp());
});
afterAll(stopTestApp);

let n = 0;
const forgot = (/** @type {string} */ email) =>
  request(app).post('/api/v1/auth/password/forgot').send({ email });
const reset = (/** @type {string} */ token, password = 'battery-staple-9') =>
  request(app).post('/api/v1/auth/password/reset').send({ token, password });
const tokensTo = (/** @type {string} */ to) =>
  mailer.outbox.filter((m) => m.to === to).map((m) => /token=([\w-]+)/.exec(m.text)?.[1] ?? '');
const live = async (/** @type {string} */ email) => {
  const user = await User.findOne({ email });
  return PasswordReset.countDocuments({
    userId: user?._id,
    usedAt: null,
    expiresAt: { $gt: new Date() },
  });
};

describe('reset links', () => {
  it('a password change cancels the outstanding link', async () => {
    const m = await registerMerchant(app);
    await forgot(m.email);
    const [token] = tokensTo(m.email);
    const changed = await request(app)
      .post('/api/v1/auth/password/change')
      .set('Authorization', `Bearer ${m.token}`)
      .set('Idempotency-Key', `rl-${Date.now()}-${n++}`)
      .send({ currentPassword: 'correct-horse-1', newPassword: 'another-horse-2' });
    expect(changed.status).toBe(200);
    expect(await live(m.email)).toBe(0);
    const res = await reset(token);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('RESET_INVALID');
  });

  it('a reset leaves no live link behind', async () => {
    const m = await registerMerchant(app);
    await forgot(m.email);
    expect((await reset(tokensTo(m.email)[0])).status).toBe(200);
    expect(await live(m.email)).toBe(0);
  });

  it('two requests at once leave exactly one live link, and only its token works', async () => {
    const m = await registerMerchant(app);
    await Promise.all(Array.from({ length: 6 }, () => forgot(m.email)));
    expect(await live(m.email)).toBe(1);
    const results = [];
    for (const t of tokensTo(m.email))
      results.push((await reset(t, `battery-staple-${results.length}`)).status);
    expect(results.filter((s) => s === 200)).toHaveLength(1);
  });
});
