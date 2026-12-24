// The sweep of states that wait for a person (audit round 2, item 10): docs/held-states.md names who ends each one, and these checks keep it true.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, event, pendingPayment } from './helpers/webhooks.js';
import { ReconException } from '../src/models/reconException.js';
import { WebhookEvent } from '../src/models/webhookEvent.js';
import { retryDueEvents } from '../src/services/webhookService.js';
import { OUTCOMES } from '../src/services/exceptionResolutionService.js';

const root = new URL('../../', import.meta.url);
const doc = () => readFileSync(new URL('docs/held-states.md', root), 'utf8');
/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

describe('docs/held-states.md', () => {
  it('names a test file that exists for every state', () => {
    const files = new Set(
      readdirSync(new URL('backend/test/', root))
        .concat(readdirSync(new URL('e2e/', root)))
        .concat(readdirSync(new URL('frontend/test/', root))),
    );
    const rows = doc()
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('| State') && !l.startsWith('| ---'));
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const row of rows) {
      const cells = row.split('|').map((c) => c.trim());
      const named = [...cells[cells.length - 2].matchAll(/`([\w.-]+\.(?:js|jsx))`/g)].map(
        (m) => m[1],
      );
      expect(named.length, row).toBeGreaterThan(0);
      for (const f of named) expect(files.has(f), `${f} (${cells[1]})`).toBe(true);
    }
  });

  it('has a row for every reconciliation reason', () => {
    const reasons = /** @type {string[]} */ (
      /** @type {any} */ (ReconException.schema.path('reason')).enumValues
    );
    for (const r of reasons) expect(doc(), r).toContain(r);
  });

  it('every reason that holds something has an outcome, and those that hold nothing take a note only', () => {
    expect(Object.keys(OUTCOMES).sort()).toEqual([
      'capture_mismatch',
      'refund_after_release',
      'refund_mismatch',
    ]);
  });
});

describe('a gateway event that dies for a known merchant', () => {
  it('opens an exception a person can resolve, instead of ending as a row nobody reads', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 50000);
    // A refund before the capture is deferred; after the last attempt it is dead.
    const early = event('refund.processed', {
      gatewayPaymentId: p.gatewayPaymentId,
      refundId: 'gwr_x',
      reference: 'a'.repeat(24),
      amount: 100,
      currency: 'INR',
    });
    await postWebhook(app, 'swiftpay', early);
    await WebhookEvent.updateOne(
      { eventId: early.id },
      { $set: { attempts: 9, nextRetryAt: new Date(Date.now() - 1000) } },
    );
    await retryDueEvents();
    expect((await WebhookEvent.findOne({ eventId: early.id }))?.status).toBe('dead');
    const ex = await ReconException.findOne({ reason: 'webhook_dead', reference: early.id });
    expect(ex?.status).toBe('open');
    const res = await request(app)
      .post(`/api/v1/reconciliation/exceptions/${ex?._id}/resolve`)
      .set('Authorization', `Bearer ${m.token}`)
      .send({ note: 'compared with the gateway dashboard' });
    expect(res.status).toBe(200);
  });
});
