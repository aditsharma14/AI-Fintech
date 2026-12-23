// Resolving a reconciliation exception needs a written note: it is the record of why the money question was closed (audit round 1, item 5d).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { ReconException } from '../src/models/reconException.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

async function openException() {
  const m = await registerMerchant(app);
  const ex = await ReconException.create({
    merchantId: m.merchantId,
    gateway: 'swiftpay',
    date: '2026-12-01',
    reason: 'amount_mismatch',
    reference: `ref-${Math.random()}`,
    expected: 100,
    actual: 90,
  });
  const resolve = (/** @type {object | undefined} */ body) =>
    request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex._id}/resolve`)
      .set('Authorization', `Bearer ${m.token}`)
      .send(body);
  return { ex, resolve };
}

describe('resolving an exception', () => {
  it('without a note is refused and the exception stays open', async () => {
    const { ex, resolve } = await openException();
    for (const body of [{}, { note: '' }, { note: '   ' }])
      expect((await resolve(body)).status, JSON.stringify(body)).toBe(400);
    expect((await ReconException.findById(ex._id))?.status).toBe('open');
  });

  it('with a note closes it and keeps the note (trimmed)', async () => {
    const { ex, resolve } = await openException();
    const res = await resolve({ note: '  gateway corrected the file  ' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'resolved', note: 'gateway corrected the file' });
    expect((await ReconException.findById(ex._id))?.note).toBe('gateway corrected the file');
  });
});
