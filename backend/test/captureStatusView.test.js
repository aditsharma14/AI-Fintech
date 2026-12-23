// getStatus carries what the gateway really charged, for the mock gateway and for Razorpay (the capture check needs both).
import { describe, it, expect } from 'vitest';
import { createRazorpayClient } from '../src/lib/razorpay.js';

/** @param {unknown[]} items */
const client = (items) =>
  createRazorpayClient({
    keyId: 'rzp_test_fake',
    keySecret: 'fake-secret',
    fetchImpl: async () => new Response(JSON.stringify({ items }), { status: 200 }),
  });

describe('razorpay getStatus', () => {
  it('reports the captured payment amount and currency', async () => {
    const got = await client([
      { id: 'pay_1', status: 'failed', amount: 1, currency: 'INR' },
      { id: 'pay_2', status: 'captured', amount: 50000, currency: 'USD' },
    ]).getStatus('razorpay', 'order_1');
    expect(got).toEqual({ status: 'captured', amount: 50000, currency: 'USD' });
  });

  it('reports no amount for a payment that is not captured', async () => {
    const got = await client([
      { id: 'pay_1', status: 'created', amount: 50000, currency: 'INR' },
    ]).getStatus('razorpay', 'order_1');
    expect(got).toEqual({ status: 'pending', amount: undefined, currency: undefined });
  });
});
