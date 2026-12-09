// Mock gateway settlement file and bank statement: T+1 window, net of fee+GST, injected anomalies, HTTP endpoints.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { buildBankStatement, buildSettlementFile, dayStart } from '../mockgw/settlement.js';
import { createMockGateways } from '../mockgw/app.js';
import { computeFees } from '../src/lib/fees.js';

const D = '2026-03-10';
const capturedOnPrevDay = dayStart(D) - 3600_000; // 23:00 on the 9th
/** @param {string} id @param {number} amount @param {Partial<{ capturedAt: number, status: string, gateway: string }>} [o] */
const pay = (id, amount, o = {}) => ({
  id,
  gateway: 'swiftpay',
  reference: `ref_${id}`,
  amount,
  status: 'captured',
  capturedAt: capturedOnPrevDay,
  ...o,
});

describe('buildSettlementFile', () => {
  it('lists previous-day captures of this gateway only, net of fee and GST', () => {
    const payments = [
      pay('a', 100000),
      pay('b', 50000, { capturedAt: dayStart(D) + 1000 }), // captured on the settlement day itself: next file
      pay('c', 70000, { gateway: 'flakypay' }),
      pay('d', 70000, { status: 'failed' }),
    ];
    const { rows } = buildSettlementFile({ payments, gateway: 'swiftpay', date: D });
    expect(rows).toHaveLength(1);
    const { fee, gst } = computeFees(100000);
    expect(rows[0]).toMatchObject({
      gatewayPaymentId: 'a',
      grossAmount: 100000,
      fee,
      gst,
      netAmount: 100000 - fee - gst,
    });
  });

  it('injects missing, duplicate and mismatch rows into the file but not into the bank amount', () => {
    const payments = [pay('a', 10000), pay('b', 20000), pay('c', 30000)];
    const file = buildSettlementFile({
      payments,
      gateway: 'swiftpay',
      date: D,
      anomalies: {
        missing: ['ref_a'],
        duplicate: ['ref_b'],
        mismatch: [{ reference: 'ref_c', delta: 100 }],
      },
    });
    expect(file.rows.map((r) => r.gatewayPaymentId)).toEqual(['b', 'b', 'c']);
    expect(file.rows.find((r) => r.gatewayPaymentId === 'c')?.grossAmount).toBe(30100);
    const clean = buildSettlementFile({ payments, gateway: 'swiftpay', date: D });
    expect(buildBankStatement(file).amount).toBe(buildBankStatement(clean).amount);
  });
});

describe('mock gateway endpoints', () => {
  it('serves the file and the bank statement, validates the date, and accepts anomalies', async () => {
    const gw = createMockGateways({ random: () => 0.5, now: () => dayStart(D) - 3600_000 });
    const created = await request(gw.app)
      .post('/gateways/swiftpay/payments')
      .send({ reference: 'p1', amount: 50000, currency: 'INR' });
    await request(gw.app)
      .post(new URL(created.body.checkoutUrl).pathname + '/action')
      .type('form')
      .send({ action: 'pay' });
    const file = await request(gw.app).get(`/gateways/swiftpay/settlement?date=${D}`);
    expect(file.body.rows).toHaveLength(1);
    expect(file.body.rows[0].reference).toBe('p1');
    const bank = await request(gw.app).get(`/gateways/swiftpay/bank-statement?date=${D}`);
    expect(bank.body.amount).toBe(file.body.rows[0].netAmount);
    expect((await request(gw.app).get('/gateways/swiftpay/settlement?date=nope')).status).toBe(400);
    await request(gw.app)
      .put('/admin/settlement-anomalies')
      .send({ missing: ['p1'] });
    expect(
      (await request(gw.app).get(`/gateways/swiftpay/settlement?date=${D}`)).body.rows,
    ).toHaveLength(0);
    await gw.drain();
  });
});
