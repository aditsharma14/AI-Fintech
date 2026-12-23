// A credential revoked, expired or demoted between authentication and the write must not complete a money or access change (D74).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Refund } from '../src/models/refund.js';
import { User } from '../src/models/user.js';
import { ApiKey } from '../src/models/apiKey.js';
import { AuditEntry } from '../src/models/auditEntry.js';
import { requestRefund } from '../src/services/refundService.js';
import * as apiKeyService from '../src/services/apiKeyService.js';
import { getBalances } from '../src/services/ledgerService.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const bearer = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
const deps = { gatewayClient: fakeGateway() };

/** A merchant with a captured payment, a key, and a second user of the given role. */
async function world(/** @type {'developer' | 'viewer'} */ role = 'developer') {
  const m = await registerMerchant(app);
  const payment = await pendingPayment(app, m.token, 10000);
  await postWebhook(app, 'swiftpay', capturedEvent(payment));
  const made = await request(app)
    .post('/api/v1/api-keys')
    .set(bearer(m.token))
    .send({ name: 'k', scopes: ['refunds:create', 'payments:read'] });
  const user = await User.create({
    merchantId: m.merchantId,
    email: `${role}-${Math.random()}@example.com`,
    passwordHash: await bcrypt.hash('correct-horse-1', 4),
    role,
  });
  return { ...m, payment, key: made.body.data, user };
}

const keyActor = (/** @type {Awaited<ReturnType<typeof world>>} */ w) => ({
  merchantId: w.merchantId,
  userId: null,
  role: /** @type {const} */ ('developer'),
  kind: /** @type {const} */ ('apikey'),
  keyId: String(w.key.id),
});
const userActor = (
  /** @type {Awaited<ReturnType<typeof world>>} */ w,
  /** @type {'owner' | 'developer' | 'viewer'} */ role,
) => ({
  merchantId: w.merchantId,
  userId: String(w.user._id),
  role,
  kind: /** @type {const} */ ('user'),
});

describe('refund request re-checks the actor inside the transaction', () => {
  it('a key revoked after authentication cannot refund; nothing is reserved or posted', async () => {
    const w = await world();
    const before = await getBalances(w.merchantId);
    await ApiKey.updateOne({ _id: w.key.id }, { $set: { revokedAt: new Date() } });
    await expect(
      requestRefund(deps, w.merchantId, w.payment.id, { amount: 100, actor: keyActor(w) }),
    ).rejects.toMatchObject({ status: 401, code: 'ACTOR_NOT_ACTIVE' });
    expect(await Refund.countDocuments({ merchantId: w.merchantId })).toBe(0);
    expect((await getBalances(w.merchantId)).totalDebit).toBe(before.totalDebit);
  });

  it('a key whose overlap window ended, a deleted user and a demoted user are all refused; an active key and the right role pass', async () => {
    const w = await world();
    await ApiKey.updateOne({ _id: w.key.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(
      requestRefund(deps, w.merchantId, w.payment.id, { amount: 100, actor: keyActor(w) }),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_ACTIVE' });
    await ApiKey.updateOne({ _id: w.key.id }, { $set: { expiresAt: null } });
    const ok = await requestRefund(deps, w.merchantId, w.payment.id, {
      amount: 100,
      actor: keyActor(w),
    });
    expect(ok.amount).toBe(100);

    // Demoted: the token still says developer, the database says viewer.
    await User.updateOne({ _id: w.user._id }, { $set: { role: 'viewer' } });
    await expect(
      requestRefund(deps, w.merchantId, w.payment.id, {
        amount: 100,
        actor: userActor(w, 'developer'),
      }),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_ACTIVE' });
    await User.updateOne({ _id: w.user._id }, { $set: { role: 'developer' } });
    expect(
      (
        await requestRefund(deps, w.merchantId, w.payment.id, {
          amount: 100,
          actor: userActor(w, 'developer'),
        })
      ).amount,
    ).toBe(100);
    // Removed.
    await User.deleteOne({ _id: w.user._id });
    await expect(
      requestRefund(deps, w.merchantId, w.payment.id, {
        amount: 100,
        actor: userActor(w, 'developer'),
      }),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_ACTIVE' });
    expect(await Refund.countDocuments({ merchantId: w.merchantId })).toBe(2);
  });

  it("another merchant's active key id is not an active actor here", async () => {
    const a = await world();
    const b = await world();
    await expect(
      requestRefund(deps, a.merchantId, a.payment.id, {
        amount: 100,
        actor: { ...keyActor(a), keyId: String(b.key.id) },
      }),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_ACTIVE' });
  });
});

describe('administrative changes re-check the actor too', () => {
  it('a removed owner cannot create a key or leave an audit entry', async () => {
    const w = await world();
    const audits = () => AuditEntry.countDocuments({ merchantId: w.merchantId });
    const before = await audits();
    await User.updateOne({ _id: w.user._id }, { $set: { role: 'owner' } });
    await User.deleteOne({ _id: w.user._id });
    await expect(
      apiKeyService.createKey({ ...userActor(w, 'owner') }, { name: 'ghost' }),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_ACTIVE' });
    expect(await ApiKey.countDocuments({ merchantId: w.merchantId, name: 'ghost' })).toBe(0);
    expect(await audits()).toBe(before);
  });
});

describe('race: revoking a key while it is refunding (50 runs)', () => {
  it('every run ends consistent: a 202 left exactly one refund, a 401 left none, never a 5xx, ledger balanced', async () => {
    let accepted = 0;
    let refused = 0;
    for (let i = 0; i < 50; i++) {
      const w = await world();
      const [refund, revoke] = await Promise.all([
        request(app)
          .post(`/api/v1/payments/${w.payment.id}/refunds`)
          .set('x-api-key', w.key.secret)
          .set('Idempotency-Key', `race-${i}`)
          .send({ amount: 100 }),
        request(app).delete(`/api/v1/api-keys/${w.key.id}`).set(bearer(w.token)),
      ]);
      expect(revoke.status).toBe(200);
      expect([202, 401], JSON.stringify(refund.body)).toContain(refund.status);
      const made = await Refund.countDocuments({ merchantId: w.merchantId });
      expect(made).toBe(refund.status === 202 ? 1 : 0);
      if (refund.status === 202) accepted += 1;
      else refused += 1;
      expect((await getBalances(w.merchantId)).balanced).toBe(true);
      // After the revoke has completed, the key is dead for good.
      const late = await request(app)
        .post(`/api/v1/payments/${w.payment.id}/refunds`)
        .set('x-api-key', w.key.secret)
        .set('Idempotency-Key', `late-${i}`)
        .send({ amount: 100 });
      expect(late.status).toBe(401);
    }
    console.log(`revoke race: ${accepted} refunds won the race, ${refused} lost it`);
  }, 300_000);
});
