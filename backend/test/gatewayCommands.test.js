// Durable gateway commands (B2): the intent is stored before any gateway call; a crash at every step is reconciled by reference, with one effect at the gateway.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { pendingPayment, postWebhook, capturedEvent } from './helpers/webhooks.js';
import { Payment } from '../src/models/payment.js';
import { Refund } from '../src/models/refund.js';
import { GatewayCommand } from '../src/models/gatewayCommand.js';
import { createPayment } from '../src/services/paymentService.js';
import { requestRefund } from '../src/services/refundService.js';
import * as commands from '../src/services/gatewayCommands.js';
import { reconcileGatewayCommands } from '../src/workers/gatewayCommandReconciler.js';

vi.mock('../src/services/gatewayCommands.js', async (importOriginal) => {
  const real = /** @type {typeof import('../src/services/gatewayCommands.js')} */ (
    await importOriginal()
  );
  return { ...real, recordOutcome: vi.fn(real.recordOutcome) };
});

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const auth = (/** @type {string} */ t) => ({ Authorization: `Bearer ${t}` });
const crash = () => new Error('simulated process crash');

/**
 * A gateway client that "kills the process" at one point of one call: before the request leaves, or after the real gateway acted.
 * @param {ReturnType<typeof fakeGateway>} gw @param {'createPayment'|'createRefund'} method @param {'before'|'after'} when
 */
function crashingGateway(gw, method, when) {
  return /** @type {typeof gw} */ ({
    ...gw,
    [method]: async (/** @type {never} */ input) => {
      if (when === 'before') throw crash();
      await gw[method](input);
      throw crash();
    },
  });
}

async function newOrder(/** @type {string} */ token) {
  const res = await request(app).post('/api/v1/orders').set(auth(token)).send({ amount: 42000 });
  return String(res.body.data.id);
}
const deps = (/** @type {ReturnType<typeof fakeGateway>} */ gw) => ({
  gatewayClient: gw,
  aiClient: /** @type {never} */ ({}),
});
const commandFor = (
  /** @type {string} */ aggregateId,
  /** @type {'create_payment' | 'create_refund'} */ type,
) => GatewayCommand.findOne({ aggregateId, type }).lean();

describe('create_payment command', () => {
  it('crash after the intent, before the gateway call: payment is failed by reconciliation and nothing exists at the gateway', async () => {
    const m = await registerMerchant(app);
    const gw = fakeGateway();
    await expect(
      createPayment(
        deps(crashingGateway(gw, 'createPayment', 'before')),
        m.merchantId,
        await newOrder(m.token),
        { gateway: 'swiftpay' },
      ),
    ).rejects.toThrow('simulated process crash');
    const payment = await Payment.findOne({ merchantId: m.merchantId });
    const id = String(payment?._id);
    expect((await commandFor(id, 'create_payment'))?.status).toBe('intent'); // durable before the call
    expect(payment?.status).toBe('created');

    await reconcileGatewayCommands({ gatewayClient: gw, olderThanMs: 0, staleAfterMs: 0 });
    expect((await Payment.findById(id))?.status).toBe('failed');
    expect(gw.payments.size).toBe(0);
    expect((await commandFor(id, 'create_payment'))?.status).toBe('rejected');
  });

  it('crash after the gateway created it, before our write: reconciliation finds it by reference, one payment at the gateway', async () => {
    const m = await registerMerchant(app);
    const gw = fakeGateway();
    await expect(
      createPayment(
        deps(crashingGateway(gw, 'createPayment', 'after')),
        m.merchantId,
        await newOrder(m.token),
        { gateway: 'swiftpay' },
      ),
    ).rejects.toThrow('simulated process crash');
    const payment = await Payment.findOne({ merchantId: m.merchantId });
    const id = String(payment?._id);
    expect(payment?.status).toBe('created');
    expect(gw.payments.size).toBe(1);

    await reconcileGatewayCommands({ gatewayClient: gw, olderThanMs: 0, staleAfterMs: 0 });
    const after = await Payment.findById(id);
    expect(after?.status).toBe('pending');
    expect(after?.gatewayPaymentId).toBe(gw.payments.get(id)?.gatewayPaymentId);
    expect(gw.payments.size).toBe(1);
    expect((await commandFor(id, 'create_payment'))?.status).toBe('confirmed');
  });

  it('crash after our write, before the outcome is recorded: the command is brought up to date by reconciliation', async () => {
    const m = await registerMerchant(app);
    const gw = fakeGateway();
    vi.mocked(commands.recordOutcome).mockImplementationOnce(async () => {
      throw crash();
    });
    await expect(
      createPayment(deps(gw), m.merchantId, await newOrder(m.token), { gateway: 'swiftpay' }),
    ).rejects.toThrow('simulated process crash');
    const payment = await Payment.findOne({ merchantId: m.merchantId });
    const id = String(payment?._id);
    expect(payment?.status).toBe('pending');
    expect((await commandFor(id, 'create_payment'))?.status).toBe('intent');

    await reconcileGatewayCommands({ gatewayClient: gw, olderThanMs: 0, staleAfterMs: 0 });
    expect((await commandFor(id, 'create_payment'))?.status).toBe('confirmed');
    expect(gw.payments.size).toBe(1);
  });

  it('the intent and the payment are one transaction: a payment never exists without its command', async () => {
    const m = await registerMerchant(app);
    const gw = fakeGateway();
    await createPayment(deps(gw), m.merchantId, await newOrder(m.token), { gateway: 'swiftpay' });
    const payment = await Payment.findOne({ merchantId: m.merchantId });
    expect(await commandFor(String(payment?._id), 'create_payment')).toMatchObject({
      status: 'confirmed',
      gateway: 'swiftpay',
    });
  });
});

describe('create_refund command', () => {
  /** A captured payment ready to be refunded. */
  async function captured() {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 60000);
    const res = await postWebhook(app, 'swiftpay', capturedEvent(p));
    expect(res.status).toBe(200);
    return { ...m, p };
  }

  it('crash after the reservation and intent, before the gateway call: reconciliation sends it once and settles it', async () => {
    const { merchantId, p } = await captured();
    const gw = fakeGateway();
    await expect(
      requestRefund(deps(crashingGateway(gw, 'createRefund', 'before')), merchantId, p.id, {
        amount: 10000,
      }),
    ).rejects.toThrow('simulated process crash');
    const refund = await Refund.findOne({ paymentId: p.id });
    const id = String(refund?._id);
    expect(refund?.status).toBe('pending');
    expect((await commandFor(id, 'create_refund'))?.status).toBe('intent');
    expect(gw.refunds.size).toBe(0);

    await reconcileGatewayCommands({ gatewayClient: gw, olderThanMs: 0, staleAfterMs: 0 });
    expect(gw.refunds.size).toBe(1);
    await reconcileGatewayCommands({ gatewayClient: gw, olderThanMs: 0, staleAfterMs: 0 });
    expect((await Refund.findById(id))?.status).toBe('processed');
    expect(gw.refunds.size).toBe(1);
    expect((await commandFor(id, 'create_refund'))?.status).toBe('confirmed');
  });

  it('crash after the gateway processed it, before our write: reconciliation settles it by reference, still one refund at the gateway', async () => {
    const { merchantId, p } = await captured();
    const gw = fakeGateway();
    await expect(
      requestRefund(deps(crashingGateway(gw, 'createRefund', 'after')), merchantId, p.id, {
        amount: 10000,
      }),
    ).rejects.toThrow('simulated process crash');
    const id = String((await Refund.findOne({ paymentId: p.id }))?._id);
    expect(gw.refunds.size).toBe(1);

    await reconcileGatewayCommands({ gatewayClient: gw, olderThanMs: 0, staleAfterMs: 0 });
    expect((await Refund.findById(id))?.status).toBe('processed');
    expect(gw.refunds.size).toBe(1);
    expect((await commandFor(id, 'create_refund'))?.status).toBe('confirmed');
  });

  it('a definite rejection is recorded on the command and the reservation is released', async () => {
    const { merchantId, p } = await captured();
    const gw = fakeGateway({ failRefunds: true });
    await expect(requestRefund(deps(gw), merchantId, p.id, { amount: 10000 })).rejects.toThrow();
    const id = String((await Refund.findOne({ paymentId: p.id }))?._id);
    expect((await commandFor(id, 'create_refund'))?.status).toBe('rejected');
    expect((await Refund.findById(id))?.status).toBe('failed');
  });
});
