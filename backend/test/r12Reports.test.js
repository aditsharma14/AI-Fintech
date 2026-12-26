// A second report about the same gateway refund, at other figures, is kept on the open review; a person chooses which figures to book and cannot book ones they have not seen.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, event, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { ReconException } from '../src/models/reconException.js';
import { Refund } from '../src/models/refund.js';

const gateway = fakeGateway();
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp(gateway));
});
afterAll(stopTestApp);
beforeEach(() => gateway.setRefundMode('ok'));

/** @param {Record<string, string>} auth @param {unknown} id @param {Record<string, unknown>} body */
const resolve = (auth, id, body) =>
  request(app).post(`/api/v1/reconciliation/exceptions/${id}/resolve`).set(auth).send(body);

/** A payment of 50000 with an unknown gateway refund reported at 20000. */
async function reported() {
  const m = await registerMerchant(app);
  const auth = { Authorization: `Bearer ${m.token}` };
  const p = await pendingPayment(app, m.token, 50000);
  await postWebhook(app, 'swiftpay', capturedEvent(p));
  const report = (/** @type {Record<string, unknown>} */ over = {}, id = `evt_${randomUUID()}`) =>
    postWebhook(
      app,
      'swiftpay',
      event(
        'refund.processed',
        {
          gatewayPaymentId: p.gatewayPaymentId,
          refundId: 'gwr_reports',
          reference: 'not_ours',
          amount: 20000,
          currency: 'INR',
          ...over,
        },
        id,
      ),
    );
  await report();
  const open = () => ReconException.find({ paymentId: p.id, status: 'open' });
  const listed = async () =>
    (
      await request(app).get('/api/v1/reconciliation/exceptions?status=open').set(auth)
    ).body.data.find((/** @type {{ paymentId: string }} */ e) => e.paymentId === p.id);
  return { m, auth, p, report, open, listed };
}

describe('every report about one gateway refund stays on its open review', () => {
  it('a second report at another amount, and one in another currency, are kept and listed', async () => {
    const c = await reported();
    await c.report({ amount: 19000 });
    await c.report({ amount: 19000, currency: 'USD' });
    expect(await c.open()).toHaveLength(1);
    const shown = await c.listed();
    expect(
      shown.reports.map((/** @type {{ amount: number, currency: string }} */ r) => [
        r.amount,
        r.currency,
      ]),
    ).toEqual([
      [20000, 'INR'],
      [19000, 'INR'],
      [19000, 'USD'],
    ]);
  });

  it('the same figures again (a redelivery, or a new event id) add nothing', async () => {
    const c = await reported();
    const ev = `evt_${randomUUID()}`;
    await c.report({ amount: 19000 }, ev);
    await c.report({ amount: 19000 }, ev);
    await c.report({ amount: 19000 });
    await c.report({ amount: 19000 });
    expect((await c.listed()).reports).toHaveLength(2);
  });
});

describe('the gateway goes back to figures it reported earlier', () => {
  it('the older figures are the latest report again, and a page that read two reports gets a 409', async () => {
    const c = await reported();
    await c.report({ amount: 19000 });
    const [ex] = await c.open();
    await c.report({}); // back to 20000, the figures of the first report
    const shown = await c.listed();
    expect(shown.reports.map((/** @type {{ amount: number }} */ r) => r.amount)).toEqual([
      20000, 19000, 20000,
    ]);
    const stale = await resolve(c.auth, ex?.id, {
      note: 'old page',
      outcome: 'not_refunded',
      seen: 2,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('REVIEW_CHANGED');
  });
});

describe('a person chooses the figures to book, and has seen all of them', () => {
  it('booking with several reports needs figures that are one of the reports', async () => {
    const c = await reported();
    await c.report({ amount: 19000 });
    const [ex] = await c.open();
    const base = { note: 'book it', outcome: 'book_external_refund', seen: 2 };
    const none = await resolve(c.auth, ex?.id, base);
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe('FIGURES_REQUIRED');
    const other = await resolve(c.auth, ex?.id, {
      ...base,
      figures: { amount: 5, currency: 'INR' },
    });
    expect(other.status).toBe(400);
    expect(other.body.error.code).toBe('FIGURES_UNKNOWN');
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
    const done = await resolve(c.auth, ex?.id, {
      ...base,
      figures: { amount: 19000, currency: 'INR' },
    });
    expect(done.status).toBe(200);
    const [booked] = await Refund.find({ paymentId: c.p.id });
    expect(booked?.amount).toBe(19000);
  });

  it('a page loaded before the new report gets a 409 and books nothing', async () => {
    const c = await reported();
    const [ex] = await c.open();
    await c.report({ amount: 19000 });
    const stale = await resolve(c.auth, ex?.id, {
      note: 'old page',
      outcome: 'book_external_refund',
      seen: 1,
      figures: { amount: 20000, currency: 'INR' },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('REVIEW_CHANGED');
    expect(await Refund.countDocuments({ paymentId: c.p.id })).toBe(0);
    expect(await c.open()).toHaveLength(1);
  });

  it('a dismissal needs the person to have seen every report too', async () => {
    const c = await reported();
    const [ex] = await c.open();
    await c.report({ amount: 19000 });
    const noSeen = await resolve(c.auth, ex?.id, { note: 'no', outcome: 'not_refunded' });
    expect(noSeen.status).toBe(409);
    const stale = await resolve(c.auth, ex?.id, { note: 'no', outcome: 'not_refunded', seen: 1 });
    expect(stale.status).toBe(409);
    const ok = await resolve(c.auth, ex?.id, { note: 'no', outcome: 'not_refunded', seen: 2 });
    expect(ok.status).toBe(200);
  });

  it('a review with one report still resolves without figures or seen', async () => {
    const c = await reported();
    const [ex] = await c.open();
    expect(
      (await resolve(c.auth, ex?.id, { note: 'book', outcome: 'book_external_refund' })).status,
    ).toBe(200);
  });

  it('recorded_elsewhere is refused when ANY report could be booked here', async () => {
    const c = await reported();
    await c.report({ amount: 60000 }); // cannot fit 50000
    const [ex] = await c.open();
    expect(
      (await resolve(c.auth, ex?.id, { note: 'x', outcome: 'recorded_elsewhere', seen: 2 })).status,
    ).toBe(409);
  });
});
