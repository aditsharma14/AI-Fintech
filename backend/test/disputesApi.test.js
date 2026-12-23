// Read-only disputes API: list, detail, held amounts, tenant isolation (audit round 1, item 5a).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { User } from '../src/models/user.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** A merchant with a captured 100000 payment and one dispute through the given webhook kinds. */
async function withDispute(/** @type {Array<'opened'|'lost'|'won'>} */ kinds, amount = 40000) {
  const m = await registerMerchant(app);
  const p = await pendingPayment(app, m.token, 100000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  const disputeId = `dp_${p.id}`;
  for (const kind of kinds)
    await postWebhook(
      app,
      'swiftpay',
      event(`dispute.${kind}`, {
        gatewayPaymentId: p.gatewayPaymentId,
        disputeId,
        currency: 'INR',
        amount,
      }),
    );
  return { ...m, p, disputeId, auth: { Authorization: `Bearer ${m.token}` } };
}

describe('GET /disputes', () => {
  it('lists the merchant disputes with the held amount, and the total still held', async () => {
    const m = await withDispute(['opened']);
    const res = await request(app).get('/api/v1/disputes').set(m.auth);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      paymentId: m.p.id,
      gatewayDisputeId: m.disputeId,
      amount: 40000,
      status: 'opened',
      heldAmount: 40000,
      overcommitted: false,
    });
    expect(res.body.meta.totalHeld).toBe(40000);
  });

  it('a won dispute holds nothing, and a lost one is gone, not held', async () => {
    const won = await withDispute(['opened', 'won']);
    const lost = await withDispute(['opened', 'lost']);
    const w = await request(app).get('/api/v1/disputes').set(won.auth);
    const l = await request(app).get('/api/v1/disputes').set(lost.auth);
    expect(w.body.data[0]).toMatchObject({ status: 'won', heldAmount: 0 });
    expect(l.body.data[0]).toMatchObject({ status: 'lost', heldAmount: 0 });
    expect([w.body.meta.totalHeld, l.body.meta.totalHeld]).toEqual([0, 0]);
  });

  it('filters by status and rejects unknown query parameters', async () => {
    const m = await withDispute(['opened', 'won']);
    const some = await request(app).get('/api/v1/disputes?status=won').set(m.auth);
    const none = await request(app).get('/api/v1/disputes?status=opened').set(m.auth);
    expect([some.body.data.length, none.body.data.length]).toEqual([1, 0]);
    expect((await request(app).get('/api/v1/disputes?merchantId=x').set(m.auth)).status).toBe(400);
  });

  it('never shows another merchant disputes, in the list or by id', async () => {
    const a = await withDispute(['opened']);
    const b = await withDispute(['opened']);
    const list = await request(app).get('/api/v1/disputes').set(b.auth);
    expect(list.body.data.map((/** @type {{ paymentId: string }} */ d) => d.paymentId)).toEqual([
      b.p.id,
    ]);
    const aId = (await request(app).get('/api/v1/disputes').set(a.auth)).body.data[0].id;
    expect((await request(app).get(`/api/v1/disputes/${aId}`).set(b.auth)).status).toBe(404);
  });

  it('needs a login, and a viewer may read', async () => {
    const m = await withDispute(['opened']);
    expect((await request(app).get('/api/v1/disputes')).status).toBe(401);
    await User.create({
      merchantId: m.merchantId,
      email: 'v-disputes@example.com',
      passwordHash: await bcrypt.hash('correct-horse-1', 4),
      role: 'viewer',
    });
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'v-disputes@example.com', password: 'correct-horse-1' });
    const res = await request(app)
      .get('/api/v1/disputes')
      .set('Authorization', `Bearer ${login.body.data.accessToken}`);
    expect(res.status).toBe(200);
  });
});

describe('GET /disputes/:id', () => {
  it('returns the dispute with its payment amounts', async () => {
    const m = await withDispute(['opened']);
    const id = (await request(app).get('/api/v1/disputes').set(m.auth)).body.data[0].id;
    const res = await request(app).get(`/api/v1/disputes/${id}`).set(m.auth);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id,
      amount: 40000,
      payment: { id: m.p.id, amount: 100000, disputedAmount: 40000, refundableAmount: 60000 },
    });
  });

  it('is 400 for a malformed id and 404 for an unknown one', async () => {
    const m = await withDispute(['opened']);
    expect((await request(app).get('/api/v1/disputes/not-an-id').set(m.auth)).status).toBe(400);
    expect(
      (
        await request(app)
          .get(`/api/v1/disputes/${'a'.repeat(24)}`)
          .set(m.auth)
      ).status,
    ).toBe(404);
  });

  it('has no write routes', async () => {
    const m = await withDispute(['opened']);
    for (const method of /** @type {const} */ (['post', 'put', 'patch', 'delete']))
      expect((await request(app)[method]('/api/v1/disputes').set(m.auth)).status).toBe(404);
  });
});
