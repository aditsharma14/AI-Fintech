// Demo data (F6): one merchant with payments in every interesting state, postings that follow docs/ledger-postings.md, and a few incidents
// to explore.
// Demo-only module: it must never appear in a normal build (CI checks the bundle).

let counter = 0;
/** 24-hex ids, stable per seed run. */
const oid = () => (++counter).toString(16).padStart(24, '0');
const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();

const FEE = 0.02;
const GST = 0.18;

const MIN = 60_000;
export const DEMO_SCOPES = [
  'payments:read',
  'payments:create',
  'refunds:create',
  'ledger:read',
  'webhooks:read',
  'webhooks:manage',
  'apikeys:read',
];
const PAID = ['captured', 'partially_refunded', 'refunded'];

/** @typedef {{ db: any, now: number }} Seed */

/**
 * A balanced posting, newest first.
 * @param {Seed} s
 * @param {{ reference: string, key: string, at: number }} head
 * @param {[string,'debit'|'credit',number][]} lines
 */
function entry({ db }, { reference, key, at }, lines) {
  db.entries.unshift({
    id: oid(),
    reference,
    key,
    reversalOf: null,
    lines: lines.map(([account, side, amount]) => ({ account, side, amount })),
    createdAt: iso(at),
  });
}

/** Dr gateway_receivable / Cr customer_clearing, then the fee and GST allocation. @param {Seed} s @param {any} p @param {number} at */
function capture(s, p, at) {
  const A = p.amount;
  const F = Math.round(A * FEE);
  const G = Math.round(F * GST);
  entry(s, { reference: p.id, key: `capture:${p.id}`, at }, [
    ['gateway_receivable', 'debit', A],
    ['customer_clearing', 'credit', A],
  ]);
  entry(s, { reference: p.id, key: `allocate:${p.id}`, at }, [
    ['customer_clearing', 'debit', A],
    ['fees_expense', 'debit', F],
    ['gst_on_fees', 'debit', G],
    ['merchant_balance', 'credit', A],
    ['gateway_receivable', 'credit', F + G],
  ]);
}

/** status, amount, age in minutes @type {[string, number, number][]} */
const SPECS = [
  ['captured', 129900, 60 * 30],
  ['captured', 49900, 60 * 20],
  ['partially_refunded', 250000, 60 * 12],
  ['refunded', 19900, 60 * 9],
  ['captured', 74900, 60 * 5],
  ['pending', 8900, 90],
  ['pending', 15900, 4],
  ['failed', 33900, 60 * 3],
  ['expired', 5900, 60 * 26],
  ['captured', 99900, 60 * 2],
];

/** @param {string} status @param {number} amount @param {number} i @param {number} created */
function seedOrder(status, amount, i, created) {
  return {
    id: oid(),
    amount,
    currency: 'INR',
    receipt: `rcpt_${1001 + i}`,
    status: PAID.includes(status) ? 'paid' : 'created',
    createdAt: iso(created - MIN),
  };
}

/** @param {any} order @param {string} status @param {number} i @param {number} created */
function seedPayment(order, status, i, created) {
  const risky = i === 7;
  return {
    id: oid(),
    orderId: order.id,
    gateway: 'swiftpay',
    amount: order.amount,
    refundedAmount: 0,
    currency: 'INR',
    status,
    gatewayPaymentId: `sp_${(5000 + i).toString(36)}`,
    checkoutUrl: null,
    riskScore: risky ? 0.91 : Number((0.04 + (i % 5) * 0.03).toFixed(2)),
    riskDecision: risky ? 'review' : 'allow',
    riskReasons: risky ? ["amount far above this merchant's median", 'new device'] : [],
    riskModelVersion: 'demo-logreg-1',
    createdAt: iso(created),
    updatedAt: iso(created + 2 * MIN),
    timeline: /** @type {any[]} */ ([
      { from: null, to: 'created', at: iso(created) },
      { from: 'created', to: 'pending', at: iso(created + MIN) },
    ]),
  };
}

/**
 * Moves a seeded payment to its final state, with the postings a captured one has.
 * @param {Seed} s
 * @param {any} p
 * @param {string} status
 * @param {number} created
 */
function settleSeeded(s, p, status, created) {
  const at = created + 2 * MIN;
  if (PAID.includes(status)) {
    p.timeline.push({ from: 'pending', to: 'captured', at: iso(at) });
    capture(s, p, at);
  } else if (status === 'failed' || status === 'expired')
    p.timeline.push({
      from: 'pending',
      to: status,
      reason: status === 'failed' ? 'gateway declined' : 'checkout not completed',
      at: iso(at),
    });
}

/** @param {Seed} s */
function seedPayments(s) {
  SPECS.forEach(([status, amount, ageMin], i) => {
    const created = s.now - ageMin * MIN;
    const order = seedOrder(status, amount, i, created);
    const p = seedPayment(order, status, i, created);
    settleSeeded(s, p, status, created);
    s.db.orders.unshift(order);
    s.db.payments.unshift(p);
  });
}

/**
 * A refund with its reserve (and, once processed, settle) postings.
 * @param {Seed} s
 * @param {any} p
 * @param {{ amount: number, status: string, reason: string | null }} spec
 */
function refundOn(s, p, { amount, status, reason }) {
  const r = {
    id: oid(),
    paymentId: p.id,
    amount,
    status,
    reason,
    held: false,
    createdAt: iso(Date.parse(p.updatedAt) + 10 * MIN),
  };
  s.db.refunds.unshift(r);
  entry(s, { reference: p.id, key: `refund-reserve:${r.id}`, at: Date.parse(r.createdAt) }, [
    ['merchant_balance', 'debit', amount],
    ['refunds_payable', 'credit', amount],
  ]);
  if (status === 'processed') {
    p.refundedAmount += amount;
    entry(s, { reference: p.id, key: `refund-settle:${r.id}`, at: Date.parse(r.createdAt) + MIN }, [
      ['refunds_payable', 'debit', amount],
      ['gateway_receivable', 'credit', amount],
    ]);
  }
}

/** One open, one won and one lost dispute, with the postings the real ledger makes. @param {Seed} s @param {any[]} caps */
function seedDisputes(s, caps) {
  const specs = /** @type {const} */ ([
    ['opened', 20000],
    ['won', 15000],
    ['lost', 10000],
  ]);
  specs.forEach(([status, amount], i) => {
    const p = caps[i];
    const openedAt = Date.parse(p.updatedAt) + 20 * MIN;
    const d = {
      id: oid(),
      paymentId: p.id,
      gateway: 'swiftpay',
      gatewayDisputeId: `dp_demo_${i + 1}`,
      amount,
      status,
      overcommitted: false,
      createdAt: iso(openedAt),
      closedAt: status === 'opened' ? null : iso(openedAt + 60 * MIN),
    };
    s.db.disputes.unshift(d);
    entry(s, { reference: p.id, key: `dispute-open:${d.id}`, at: openedAt }, [
      ['merchant_balance', 'debit', amount],
      ['disputes_held', 'credit', amount],
    ]);
    if (status === 'opened') p.disputedAmount = amount;
    if (status === 'won')
      entry(s, { reference: p.id, key: `dispute-won:${d.id}`, at: openedAt + 60 * MIN }, [
        ['disputes_held', 'debit', amount],
        ['merchant_balance', 'credit', amount],
      ]);
    if (status === 'lost') {
      p.disputedAmount = amount;
      entry(s, { reference: p.id, key: `dispute-lost:${d.id}`, at: openedAt + 60 * MIN }, [
        ['disputes_held', 'debit', amount],
        ['gateway_receivable', 'credit', amount],
      ]);
    }
  });
}

/** One delivered, one dead (the incident to investigate), one pending. @param {Seed} s @param {any[]} caps */
function seedDeliveries({ db, now }, caps) {
  const dlv = (
    /** @type {any} */ p,
    /** @type {string} */ status,
    /** @type {number} */ attempts,
    /** @type {string|null} */ lastError,
  ) => ({
    id: oid(),
    type: 'payment.captured',
    paymentId: p.id,
    status,
    attempts,
    nextAttemptAt: status === 'pending' ? iso(now + 2 * MIN) : null,
    lastError,
    createdAt: iso(Date.parse(p.createdAt) + 3 * MIN),
    payload: { type: 'payment.captured', data: { paymentId: p.id, amount: p.amount } },
    attemptLog: Array.from({ length: attempts }, (_, n) => ({
      attempt: n + 1,
      outcome: status === 'delivered' ? 'ok' : 'failed',
      statusCode: status === 'delivered' ? 200 : 500,
    })),
  });
  db.deliveries.push(
    dlv(caps[0], 'delivered', 1, null),
    dlv(caps[1], 'dead', 6, 'HTTP 500'),
    dlv(caps[2], 'pending', 0, null),
  );
}

/** @param {Seed} s @param {any} p @param {{ reason: string, actual: number | null, createdAgo: number }} what */
function exceptionFor({ now }, p, { reason, actual, createdAgo }) {
  return {
    id: oid(),
    gateway: 'swiftpay',
    date: iso(now - 86400_000).slice(0, 10),
    reason,
    reference: p.id,
    expected: p.amount,
    actual,
    status: 'open',
    note: null,
    createdAt: iso(now - createdAgo),
  };
}

/** The empty store with the merchant's user, one API key and the webhook endpoint. @param {number} now */
function emptyStore(now) {
  const merchantId = oid();
  const user = { id: oid(), email: 'demo@aegis.example', role: 'owner', merchantId };
  return {
    user,
    password: 'demo-password',
    orders: [],
    payments: [],
    refunds: [],
    entries: [],
    deliveries: [],
    disputes: [],
    members: [{ ...user, createdAt: iso(now - 30 * 86400_000) }],
    invites: [],
    resets: [],
    exceptions: [],
    apiKeys: [
      {
        id: oid(),
        name: 'Demo key',
        prefix: 'ak_demo1',
        scopes: DEMO_SCOPES,
        expiresAt: null,
        createdAt: iso(now - 3 * 86400_000),
        revoked: false,
      },
    ],
    endpoint: {
      url: 'https://merchant.example/hooks',
      secret: 'whsec_demo_secret_value',
      secretPrefix: 'whsec_de',
    },
    investigations: [],
    evidencePacks: [],
    audit: [],
  };
}

/** @param {number} now */
export function createSeed(now = Date.now()) {
  counter = 0;
  /** @type {any} */
  const db = emptyStore(now);
  const s = { db, now };
  seedPayments(s);
  const byStatus = (/** @type {string} */ status) =>
    db.payments.find((/** @type {any} */ p) => p.status === status);
  refundOn(s, byStatus('partially_refunded'), {
    amount: 50000,
    status: 'processed',
    reason: 'customer returned one item',
  });
  const full = byStatus('refunded');
  refundOn(s, full, { amount: full.amount, status: 'processed', reason: 'duplicate order' });
  const caps = db.payments.filter((/** @type {any} */ p) => p.status === 'captured');
  seedDeliveries(s, caps);
  seedDisputes(s, caps);
  db.exceptions.push(
    exceptionFor(s, caps[3], {
      reason: 'amount_mismatch',
      actual: caps[3].amount - 1200,
      createdAgo: 3600_000,
    }),
    exceptionFor(s, caps[2], {
      reason: 'missing_in_settlement',
      actual: null,
      createdAgo: 3500_000,
    }),
  );
  db.nextId = oid;
  return db;
}
