// Failure-modes S6: the process dies inside the capture transaction after the postings were written; nothing is half-applied and the redelivery or poller captures exactly once.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';
import { foldDeltas } from '../src/services/balanceCheckpoint.js';
import * as settlement from '../src/services/settlementService.js';

vi.mock('../src/services/settlementService.js', async (importOriginal) => {
  const real = /** @type {typeof import('../src/services/settlementService.js')} */ (
    await importOriginal()
  );
  return { ...real, capture: vi.fn(real.capture) };
});

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

describe('crash inside the capture transaction', () => {
  it('rolls everything back, then the redelivered webhook captures exactly once', async () => {
    const m = await registerMerchant(app);
    const payment = await pendingPayment(app, m.token, 75000);
    const real = vi.mocked(settlement.capture).getMockImplementation();
    vi.mocked(settlement.capture).mockImplementationOnce(async (p, session, seen) => {
      await /** @type {NonNullable<typeof real>} */ (real)(p, session, seen); // postings, state and outbox written in the session...
      throw new Error('process died before commit'); // ...then the process dies
    });

    const body = capturedEvent(payment);
    const first = await postWebhook(app, 'swiftpay', body);
    expect(first.status).toBeGreaterThanOrEqual(500);
    expect((await Payment.findById(payment.id).lean())?.status).toBe('pending');
    expect(await JournalEntry.countDocuments({ reference: payment.id })).toBe(0);
    expect(
      await OutboxEvent.countDocuments({ aggregateId: payment.id, type: 'payment.captured' }),
    ).toBe(0);

    const redelivery = await postWebhook(app, 'swiftpay', body);
    expect(redelivery.status).toBe(200);
    expect((await Payment.findById(payment.id).lean())?.status).toBe('captured');
    expect(
      await JournalEntry.countDocuments({ reference: payment.id, reversalOf: { $exists: false } }),
    ).toBe(2);
    expect(
      await OutboxEvent.countDocuments({ aggregateId: payment.id, type: 'payment.captured' }),
    ).toBe(1);
    await foldDeltas();
    expect(await checkInvariants()).toEqual([]);
  });
});
