// Every anomaly:dispute_* result raises an exception, and refunds on that payment stop until a human resolves it (audit round 2, item 7).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { ReconException } from '../src/models/reconException.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

async function captured() {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 100000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  return { m, p, auth };
}
const open = (/** @type {string} */ id, /** @type {Record<string, unknown>} */ data) =>
  event('dispute.opened', { disputeId: `dp_${id}`, amount: 40000, currency: 'INR', ...data });
const refund = (/** @type {{ p: { id: string }, auth: Record<string, string> }} */ c) =>
  request(app)
    .post(`/api/v1/payments/${c.p.id}/refunds`)
    .set(c.auth)
    .set('Idempotency-Key', randomUUID())
    .send({ amount: 1000 });

describe('dispute anomalies', () => {
  const cases = /** @type {const} */ ([
    ['another currency', { currency: 'USD' }, 'anomaly:dispute_currency_mismatch'],
    ['no currency', { currency: undefined }, 'anomaly:dispute_currency_mismatch'],
    ['more than the payment', { amount: 900000 }, 'anomaly:dispute_amount_exceeds_payment'],
    ['no id', { disputeId: undefined }, 'anomaly:dispute_malformed'],
  ]);
  for (const [label, over, note] of cases) {
    it(`a dispute with ${label} opens an exception and blocks refunds until it is resolved`, async () => {
      const c = await captured();
      const ev = open(c.p.gatewayPaymentId, { gatewayPaymentId: c.p.gatewayPaymentId, ...over });
      await postWebhook(app, 'swiftpay', ev);
      expect((await WebhookEvent.findOne({ eventId: ev.id }))?.note).toBe(note);
      const ex = await ReconException.findOne({ reference: c.p.id, reason: 'dispute_anomaly' });
      expect(ex?.status).toBe('open');
      expect(ex?.note).toContain(note);

      const blocked = await refund(c);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe('PAYMENT_UNDER_REVIEW');

      const res = await request(app)
        .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
        .set(c.auth)
        .send({ note: 'checked with the gateway' });
      expect(res.status).toBe(200);
      expect((await refund(c)).status).toBeLessThan(300);
    });
  }

  it('a healthy dispute raises nothing and other payments are never blocked', async () => {
    const c = await captured();
    const other = await captured();
    await postWebhook(
      app,
      'swiftpay',
      open(c.p.gatewayPaymentId, { gatewayPaymentId: c.p.gatewayPaymentId }),
    );
    expect(await ReconException.countDocuments({ reference: c.p.id })).toBe(0);
    expect((await refund(other)).status).toBeLessThan(300);
  });
});
