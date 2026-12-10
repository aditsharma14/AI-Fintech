// Demo data (F6): one merchant with payments in every interesting state, postings that follow docs/ledger-postings.md, and a few incidents to explore.
// Demo-only module: it must never appear in a normal build (CI checks the bundle).

let counter = 0;
/** 24-hex ids, stable per seed run. */
const oid = () => (++counter).toString(16).padStart(24, '0');
const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();

const FEE = 0.02;
const GST = 0.18;

/** @param {number} now */
export function createSeed(now = Date.now()) {
  counter = 0;
  const min = 60_000;
  const merchantId = oid();
  const user = { id: oid(), email: 'demo@aegis.example', role: 'owner', merchantId };
  /** @type {any} */
  const db = {
    user,
    password: 'demo-password',
    orders: [],
    payments: [],
    refunds: [],
    entries: [],
    deliveries: [],
    exceptions: [],
    apiKeys: [
      {
        id: oid(),
        name: 'Demo key',
        prefix: 'ak_demo1',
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
  };
  const entry = (
    /** @type {string} */ reference,
    /** @type {string} */ key,
    /** @type {number} */ at,
    /** @type {[string,'debit'|'credit',number][]} */ lines,
  ) =>
    db.entries.unshift({
      id: oid(),
      reference,
      key,
      reversalOf: null,
      lines: lines.map(([account, side, amount]) => ({ account, side, amount })),
      createdAt: iso(at),
    });

  const capture = (/** @type {any} */ p, /** @type {number} */ at) => {
    const A = p.amount;
    const F = Math.round(A * FEE);
    const G = Math.round(F * GST);
    entry(p.id, `capture:${p.id}`, at, [
      ['gateway_receivable', 'debit', A],
      ['customer_clearing', 'credit', A],
    ]);
    entry(p.id, `allocate:${p.id}`, at, [
      ['customer_clearing', 'debit', A],
      ['fees_expense', 'debit', F],
      ['gst_on_fees', 'debit', G],
      ['merchant_balance', 'credit', A],
      ['gateway_receivable', 'credit', F + G],
    ]);
  };

  /** @type {[string, number, number][]} status, amount, age in minutes */
  const specs = [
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
  specs.forEach(([status, amount, ageMin], i) => {
    const created = now - ageMin * min;
    const order = {
      id: oid(),
      amount,
      currency: 'INR',
      receipt: `rcpt_${1001 + i}`,
      status:
        status === 'created'
          ? 'created'
          : ['captured', 'partially_refunded', 'refunded'].includes(status)
            ? 'paid'
            : 'created',
      createdAt: iso(created - min),
    };
    const risky = i === 7;
    const p = {
      id: oid(),
      orderId: order.id,
      gateway: 'swiftpay',
      amount,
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
      updatedAt: iso(created + 2 * min),
      timeline: /** @type {any[]} */ ([
        { from: null, to: 'created', at: iso(created) },
        { from: 'created', to: 'pending', at: iso(created + min) },
      ]),
    };
    if (['captured', 'partially_refunded', 'refunded'].includes(status)) {
      p.timeline.push({ from: 'pending', to: 'captured', at: iso(created + 2 * min) });
      capture(p, created + 2 * min);
    } else if (status === 'failed' || status === 'expired')
      p.timeline.push({
        from: 'pending',
        to: status,
        reason: status === 'failed' ? 'gateway declined' : 'checkout not completed',
        at: iso(created + 2 * min),
      });
    db.orders.unshift(order);
    db.payments.unshift(p);
  });

  // Refunds on the partially refunded and the refunded payment, with the reserve/settle postings.
  const refundOn = (
    /** @type {any} */ p,
    /** @type {number} */ amount,
    /** @type {string} */ status,
    /** @type {string|null} */ reason,
  ) => {
    const r = {
      id: oid(),
      paymentId: p.id,
      amount,
      status,
      reason,
      createdAt: iso(Date.parse(p.updatedAt) + 10 * min),
    };
    db.refunds.unshift(r);
    entry(p.id, `refund-reserve:${r.id}`, Date.parse(r.createdAt), [
      ['merchant_balance', 'debit', amount],
      ['refunds_payable', 'credit', amount],
    ]);
    if (status === 'processed') {
      p.refundedAmount += amount;
      entry(p.id, `refund-settle:${r.id}`, Date.parse(r.createdAt) + min, [
        ['refunds_payable', 'debit', amount],
        ['gateway_receivable', 'credit', amount],
      ]);
    }
    return r;
  };
  const partial = db.payments.find((/** @type {any} */ p) => p.status === 'partially_refunded');
  refundOn(partial, 50000, 'processed', 'customer returned one item');
  const full = db.payments.find((/** @type {any} */ p) => p.status === 'refunded');
  refundOn(full, full.amount, 'processed', 'duplicate order');

  // Webhook deliveries: one delivered, one dead (the incident to investigate), one pending.
  const caps = db.payments.filter((/** @type {any} */ p) => p.status === 'captured');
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
    nextAttemptAt: status === 'pending' ? iso(now + 2 * min) : null,
    lastError,
    createdAt: iso(Date.parse(p.createdAt) + 3 * min),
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

  // Reconciliation exceptions.
  db.exceptions.push(
    {
      id: oid(),
      gateway: 'swiftpay',
      date: iso(now - 86400_000).slice(0, 10),
      reason: 'amount_mismatch',
      reference: caps[3].id,
      expected: caps[3].amount,
      actual: caps[3].amount - 1200,
      status: 'open',
      note: null,
      createdAt: iso(now - 3600_000),
    },
    {
      id: oid(),
      gateway: 'swiftpay',
      date: iso(now - 86400_000).slice(0, 10),
      reason: 'missing_in_settlement',
      reference: caps[2].id,
      expected: caps[2].amount,
      actual: null,
      status: 'open',
      note: null,
      createdAt: iso(now - 3500_000),
    },
  );
  db.nextId = oid;
  return db;
}
