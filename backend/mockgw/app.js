// Mock gateway app: three payment gateways with different personalities behind one Express server.
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import { checkoutPage } from './checkout.js';
import { PERSONALITIES, UPI_NEVER_COMPLETES_RATE } from './personalities.js';
import { tracing } from '../src/lib/trace.js';
import { buildBankStatement, buildSettlementFile } from './settlement.js';
import { createWebhookSender } from './webhookSender.js';

/**
 * @typedef {{
 *   id: string, gateway: string, reference: string, amount: number, currency: string,
 *   status: 'pending'|'captured'|'failed'|'expired', refunded: number, createdAt: number, capturedAt?: number,
 *   token?: string, scheduled?: boolean,
 * }} GwPayment
 */

/**
 * @typedef {{
 *   apiUrl?: string, secrets?: Record<string, string>, chaos?: boolean, chaosMaxDelayMs?: number,
 *   publicUrl?: string, healthy?: boolean, random?: () => number, chaosRandom?: () => number, fetchImpl?: typeof fetch,
 *   upiDelayMs?: [number, number], expireAfterMs?: number, hangMs?: number, now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 * }} MockOptions
 * @typedef {ReturnType<typeof createEngine>} Engine
 */

const BAD_REQUEST = { error: 'bad request' };
const NOT_FOUND = { error: 'not found' };

/** @param {MockOptions} options @param {() => number} random */
function senderOptions(options, random) {
  return {
    apiUrl: options.apiUrl ?? 'http://localhost:3000',
    chaos: options.chaos ?? false,
    chaosMaxDelayMs: options.chaosMaxDelayMs ?? 30000,
    random: options.chaosRandom ?? random,
    fetchImpl: options.fetchImpl ?? fetch,
  };
}

/** Defaults for every option. @param {MockOptions} options */
function resolveOptions(options) {
  const random = options.random ?? Math.random;
  const secrets =
    options.secrets ??
    Object.fromEntries(Object.keys(PERSONALITIES).map((g) => [g, `whsec_dev_${g}`]));
  return {
    random,
    secrets,
    // healthy: a gateway with no bad days (every payment captures, nothing times out or hangs), so browser tests are deterministic.
    healthy: options.healthy ?? false,
    now: options.now ?? Date.now,
    sleep:
      options.sleep ??
      ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms).unref())),
    publicUrl: options.publicUrl ?? 'http://localhost:4000',
    upiDelay: options.upiDelayMs ?? [5000, 60000],
    expireAfterMs: options.expireAfterMs ?? 15 * 60 * 1000,
    hangMs: options.hangMs ?? 30000,
    sender: senderOptions(options, random),
  };
}

/** A create call may hang or fail like a real gateway on a bad day. @param {{ healthy: boolean, random: () => number, sleep: (ms: number) => Promise<void>, hangMs: number }} o @param {{ createTimeoutRate: number, createFailureRate: number }} personality @returns {Promise<{ status: number, body: object } | null>} */
async function badDay(o, personality) {
  if (o.healthy) return null;
  if (o.random() < personality.createTimeoutRate) {
    await o.sleep(o.hangMs);
    return { status: 504, body: { error: 'timeout' } };
  }
  if (o.random() < personality.createFailureRate)
    return { status: 503, body: { error: 'gateway unavailable' } };
  return null;
}

/** The gateway's state and behaviour (payments, expiry, completion), shared by every route group. @param {MockOptions} options */
function createEngine(options) {
  const o = resolveOptions(options);
  const { random, healthy, now, sleep, upiDelay, expireAfterMs, secrets } = o;
  const sender = createWebhookSender({ ...o.sender, secrets, sleep });
  /** @type {Map<string, GwPayment>} */
  const payments = new Map();
  /** @type {Map<string, GwPayment>} */
  const paymentsByReference = new Map();
  /** @type {Map<string, { refundId: string, amount: number, currency: string }>} */
  const refundsByReference = new Map();
  /** @type {Set<Promise<void>>} */
  const timers = new Set();

  /** Lazy expiry: a pending payment older than the window reports `expired`, like a real UPI collect request. @param {GwPayment} p */
  function refreshExpiry(p) {
    if (p.status === 'pending' && now() - p.createdAt >= expireAfterMs) p.status = 'expired';
    return p;
  }

  /** @param {GwPayment} p @param {'captured'|'failed'} outcome */
  function settle(p, outcome) {
    if (refreshExpiry(p).status !== 'pending') return;
    p.status = outcome;
    if (outcome === 'captured') p.capturedAt = now();
    sender.send(p.gateway, `payment.${outcome}`, {
      gatewayPaymentId: p.id,
      reference: p.reference,
      amount: p.amount,
      currency: p.currency,
    });
  }

  /** @param {GwPayment} p */
  function payRequested(p) {
    const personality = PERSONALITIES[p.gateway];
    const outcome = healthy || random() < personality.successRate ? 'captured' : 'failed';
    if (personality.completion === 'immediate') return settle(p, outcome);
    if ((!healthy && random() < UPI_NEVER_COMPLETES_RATE) || p.scheduled) {
      p.scheduled = true; // stays pending forever; the API poller must expire it
      return;
    }
    p.scheduled = true;
    const delay = upiDelay[0] + Math.floor(random() * (upiDelay[1] - upiDelay[0] + 1));
    const t = sleep(delay).then(() => settle(p, outcome));
    timers.add(t);
    t.finally(() => timers.delete(t));
  }

  /** Waits for in-flight webhooks and scheduled completions (tests and shutdown). */
  async function drain() {
    while (timers.size > 0) await Promise.all([...timers]);
    await sender.drain();
  }

  return {
    publicUrl: o.publicUrl,
    secrets,
    sender,
    payments,
    paymentsByReference,
    refundsByReference,
    now,
    refreshExpiry,
    settle,
    payRequested,
    badDay: (/** @type {Parameters<typeof badDay>[1]} */ personality) => badDay(o, personality),
    drain,
  };
}

const validDate = (/** @type {unknown} */ d) =>
  typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

/** Settlement files, bank statements and the test/demo anomaly control. @param {express.Express} app @param {Engine} e */
function settlementRoutes(app, e) {
  /** @type {import('./settlement.js').Anomalies} */
  let anomalies = {};
  const settlementFor = (/** @type {string} */ gateway, /** @type {string} */ date) =>
    buildSettlementFile({
      payments: [...e.payments.values()].map((p) => ({ ...p, reference: p.reference })),
      gateway,
      date,
      anomalies,
    });
  /** @param {(file: ReturnType<typeof settlementFor>) => object} shape */
  const handler =
    (shape) => (/** @type {express.Request} */ req, /** @type {express.Response} */ res) => {
      if (!PERSONALITIES[String(req.params.gw)] || !validDate(req.query.date)) {
        res.status(400).json(BAD_REQUEST);
        return;
      }
      res.json(shape(settlementFor(String(req.params.gw), String(req.query.date))));
    };
  app.get(
    '/gateways/:gw/settlement',
    handler(({ gateway, date, rows }) => ({ gateway, date, rows })),
  );
  app.get('/gateways/:gw/bank-statement', handler(buildBankStatement));
  // Test/demo control: inject missing, duplicate and amount-mismatch rows into settlement files.
  app.put('/admin/settlement-anomalies', (req, res) => {
    anomalies = req.body ?? {};
    res.json({ ok: true });
  });
}

/** @param {Engine} e @param {GwPayment} p */
const createdBody = (e, p) => ({
  gatewayPaymentId: p.id,
  checkoutUrl: `${e.publicUrl}/checkout/${p.id}`,
});

/** @param {Engine} e @param {string} gw @param {{ reference: string, amount: number, currency?: string }} req @returns {GwPayment} */
function addPayment(e, gw, { reference, amount, currency }) {
  const id = `${gw}_${randomUUID()}`;
  /** @type {GwPayment} */
  const p = {
    id,
    gateway: gw,
    reference,
    amount,
    currency: currency ?? 'INR',
    status: 'pending',
    refunded: 0,
    createdAt: e.now(),
  };
  e.payments.set(id, p);
  e.paymentsByReference.set(`${gw}:${reference}`, p);
  return p;
}

/** Creating payments and asking about them. @param {express.Express} app @param {Engine} e */
function paymentRoutes(app, e) {
  app.get('/gateways/:gw/payments/by-reference/:reference', (req, res) => {
    const p = e.paymentsByReference.get(`${req.params.gw}:${req.params.reference}`);
    if (!p) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    res.json({ ...createdBody(e, p), status: e.refreshExpiry(p).status });
  });

  app.post('/gateways/:gw/payments', async (req, res) => {
    const gw = String(req.params.gw);
    const personality = PERSONALITIES[gw];
    const { reference, amount, currency } = req.body ?? {};
    if (!personality || typeof reference !== 'string' || !Number.isSafeInteger(amount)) {
      res.status(400).json(BAD_REQUEST);
      return;
    }
    const failure = await e.badDay(personality);
    if (failure) {
      res.status(failure.status).json(failure.body);
      return;
    }
    // Idempotent by our reference (the API's payment id): a retry returns the payment created the first time.
    const p =
      e.paymentsByReference.get(`${gw}:${reference}`) ??
      addPayment(e, gw, { reference, amount, currency });
    res.status(201).json(createdBody(e, p));
  });

  /** @param {express.Request} req @param {express.Response} res */
  const status = (req, res) => {
    const p = e.payments.get(String(req.params.id));
    if (!p) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    res.json({
      status: e.refreshExpiry(p).status,
      amount: p.amount,
      currency: p.currency,
      refunded: p.refunded,
    });
  };
  app.get('/gateways/:gw/status/:id', status);
  app.get('/status/:id', status);
}

/** The hosted checkout page and its buttons. @param {express.Express} app @param {Engine} e */
function checkoutRoutes(app, e) {
  app.get('/checkout/:id', (req, res) => {
    const p = e.payments.get(String(req.params.id));
    if (!p) {
      res.status(404).send('Unknown payment');
      return;
    }
    res.type('html').send(checkoutPage({ ...e.refreshExpiry(p) }));
  });

  app.post('/checkout/:id/action', (req, res) => {
    const p = e.payments.get(String(req.params.id));
    if (!p) {
      res.status(404).send('Unknown payment');
      return;
    }
    const action = req.body?.action;
    if (action === 'pay') {
      p.token = `tok_${randomBytes(12).toString('hex')}`; // the only "card" artefact that ever exists
      e.payRequested(p);
    } else if (action === 'fail') {
      e.settle(p, 'failed');
    } // "pending" intentionally does nothing
    res.redirect(303, `/checkout/${p.id}`);
  });
}

/** Idempotent by our reference: a retried request returns the original refund instead of refunding twice. @param {express.Express} app @param {Engine} e */
function refundRoutes(app, e) {
  app.get('/gateways/:gw/refunds/:reference', (req, res) => {
    const r = e.refundsByReference.get(String(req.params.reference));
    if (!r) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    res.json({
      status: 'processed',
      refundId: r.refundId,
      amount: r.amount,
      currency: r.currency,
    });
  });

  app.post('/gateways/:gw/refunds', (req, res) => {
    const { gatewayPaymentId, amount, reference } = req.body ?? {};
    const p = e.payments.get(String(gatewayPaymentId));
    if (!p || p.gateway !== req.params.gw || !Number.isSafeInteger(amount) || amount <= 0) {
      res.status(400).json({ error: 'bad refund request' });
      return;
    }
    const existing = e.refundsByReference.get(String(reference));
    if (existing) {
      res.status(201).json({ refundId: existing.refundId, status: 'processed' });
      return;
    }
    if (p.status !== 'captured' || p.refunded + amount > p.amount) {
      res.status(409).json({ error: 'not refundable' });
      return;
    }
    p.refunded += amount;
    const refundId = `rf_${randomUUID()}`;
    e.refundsByReference.set(String(reference), { refundId, amount, currency: p.currency });
    e.sender.send(p.gateway, 'refund.processed', {
      gatewayPaymentId: p.id,
      refundId,
      reference,
      amount,
      currency: p.currency,
    });
    res.status(201).json({ refundId, status: 'processed' });
  });
}

/** A webhook sink for the browser e2e: accepts any POST under /sink/:name (2xx) and reports how many it has seen. @param {express.Express} app */
function sinkRoutes(app) {
  /** @type {Map<string, number>} */
  const sink = new Map();
  app.post('/sink/:name', (req, res) => {
    sink.set(req.params.name, (sink.get(req.params.name) ?? 0) + 1);
    res.json({ received: true });
  });
  app.get('/sink/:name', (req, res) => res.json({ received: sink.get(req.params.name) ?? 0 }));
}

/** @param {MockOptions} [options] */
export function createMockGateways(options = {}) {
  const e = createEngine(options);
  const app = express();
  app.use(tracing());
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  sinkRoutes(app);
  settlementRoutes(app, e);
  paymentRoutes(app, e);
  checkoutRoutes(app, e);
  refundRoutes(app, e);
  return { app, drain: e.drain, payments: e.payments, secrets: e.secrets };
}
