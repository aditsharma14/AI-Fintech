// Demo API (F6): an in-memory stand-in for /api/v1 that answers with the same envelopes as the real one. Pure (no MSW, no DOM), so it can be tested and checked against the OpenAPI spec.
import { createSeed } from './seed.js';

const ok = (/** @type {any} */ data, status = 200, meta = /** @type {any} */ ({})) => ({
  status,
  body: { success: true, data, error: null, meta },
});
const fail = (
  /** @type {number} */ status,
  /** @type {string} */ code,
  /** @type {string} */ message,
) => ({ status, body: { success: false, data: null, error: { code, message }, meta: {} } });
const summary = (/** @type {any} */ { timeline: _t, ...p }) => p;
const page = (
  /** @type {any[]} */ rows,
  /** @type {Record<string,string>} */ q,
  /** @type {(r:any)=>boolean} */ keep = () => true,
) => {
  const limit = Math.min(Number(q.limit) || 20, 100);
  const after = q.cursor ? rows.findIndex((r) => r.id === q.cursor) + 1 : 0;
  const matching = rows.slice(after).filter(keep);
  const items = matching.slice(0, limit);
  return ok(items, 200, {
    nextCursor: matching.length > limit ? items[items.length - 1].id : null,
    limit,
  });
};

/** Canned Copilot answers: real chunk ids from docs/, matched by keywords. The live service retrieves; the demo cannot run a model in the browser. */
const FAQ = [
  {
    words: ['stuck', 'refund'],
    id: 'runbook#stuck-refunds',
    text: 'A stuck refund means the gateway call was not confirmed; the refund resolver asks the gateway by reference and settles or releases the reservation.',
  },
  {
    words: ['dead', 'outbox', 'delivery', 'endpoint'],
    id: 'runbook#outbox-dead-letters',
    text: 'A dead delivery failed every attempt; fix the merchant endpoint, then redeliver from the Webhooks page.',
  },
  {
    words: ['reconciliation', 'exception', 'mismatch'],
    id: 'runbook#recon-exceptions',
    text: 'Each reconciliation exception names the reference and the reason; check the settlement row against the ledger before resolving it.',
  },
  {
    words: ['bcrypt', 'bcryptjs'],
    id: 'decisions#d5',
    text: 'bcryptjs is pure JavaScript, so there is no native build step in the image or in CI.',
  },
  {
    words: ['refunded', 'transition', 'state'],
    id: 'state-machine#payment-state-machine',
    text: 'Only captured and partially_refunded payments can move to a refunded state; failed, expired and refunded are terminal.',
  },
];
const IDK = "I don't know: the runbooks and docs I can search do not answer that.";

/** @param {number} [now] */
export function createDemoApi(now = Date.now()) {
  const db = createSeed(now);
  const session = () => ({ accessToken: 'demo-access-token', user: db.user });
  const find = (/** @type {any[]} */ rows, /** @type {string} */ id) =>
    rows.find((r) => r.id === id);
  const detail = (/** @type {any} */ p) => ({
    ...p,
    refunds: db.refunds
      .filter((/** @type {any} */ r) => r.paymentId === p.id)
      .map((/** @type {any} */ { paymentId: _p, ...r }) => r),
    ledgerEntries: db.entries
      .filter((/** @type {any} */ e) => e.reference === p.id)
      .map((/** @type {any} */ { reference: _r, key: _k, ...e }) => e),
  });
  const entryView = (/** @type {any} */ e) => ({
    id: e.id,
    reference: e.reference,
    reversalOf: e.reversalOf,
    lines: e.lines,
    createdAt: e.createdAt,
  });
  const delivery = (/** @type {any} */ { payload: _p, attemptLog: _a, ...d }) => d;

  const balances = () => {
    const CHART = [
      ['customer_clearing', 'liability', 'credit'],
      ['gateway_receivable', 'asset', 'debit'],
      ['merchant_balance', 'liability', 'credit'],
      ['fees_expense', 'expense', 'debit'],
      ['gst_on_fees', 'asset', 'debit'],
      ['refunds_payable', 'liability', 'credit'],
      ['bank', 'asset', 'debit'],
    ];
    let totalDebit = 0;
    let totalCredit = 0;
    const accounts = CHART.map(([account, type, normalSide]) => {
      const sum = (/** @type {string} */ side) =>
        db.entries
          .flatMap((/** @type {any} */ e) => e.lines)
          .filter((/** @type {any} */ l) => l.account === account && l.side === side)
          .reduce((/** @type {number} */ t, /** @type {any} */ l) => t + l.amount, 0);
      const debit = sum('debit');
      const credit = sum('credit');
      totalDebit += debit;
      totalCredit += credit;
      return {
        account,
        type,
        normalSide,
        debit,
        credit,
        balance: normalSide === 'debit' ? debit - credit : credit - debit,
      };
    });
    return {
      currency: 'INR',
      accounts,
      totalDebit,
      totalCredit,
      balanced: totalDebit === totalCredit,
    };
  };

  const diagnose = (/** @type {any} */ p) => {
    const dead = db.deliveries.find(
      (/** @type {any} */ d) => d.paymentId === p.id && d.status === 'dead',
    );
    const ex = db.exceptions.find(
      (/** @type {any} */ x) => x.reference === p.id && x.status === 'open',
    );
    const base = {
      id: db.nextId(),
      subjectType: 'payment',
      subjectId: p.id,
      paymentId: p.id,
      steps: 4,
      decidedAt: null,
      note: null,
      createdAt: new Date().toISOString(),
    };
    if (p.status === 'failed')
      return {
        ...base,
        rootCause: 'gateway_rejected',
        summary: 'The gateway declined this payment; it never captured.',
        evidence: [p.id],
        proposal: { action: 'none', targetId: null, reason: '' },
        status: 'none',
      };
    if (dead)
      return {
        ...base,
        rootCause: 'merchant_endpoint_failing',
        summary:
          'The merchant endpoint returned HTTP 500 on all six attempts; the payment itself is fine.',
        evidence: [dead.id],
        proposal: {
          action: 'retry_outbox_delivery',
          targetId: dead.id,
          reason: 'Retry once the endpoint is healthy.',
        },
        status: 'proposed',
      };
    if (ex)
      return {
        ...base,
        rootCause: 'settlement_mismatch',
        summary: `Reconciliation flagged ${ex.reason.replaceAll('_', ' ')} for this payment.`,
        evidence: [ex.id],
        proposal: {
          action: 'review_recon_exception',
          targetId: ex.id,
          reason: 'Compare the settlement row with the ledger.',
        },
        status: 'proposed',
      };
    if (p.status === 'pending' && Date.now() - Date.parse(p.createdAt) > 300_000)
      return {
        ...base,
        rootCause: 'awaiting_gateway_confirmation',
        summary: 'The payment has been pending for a long time and no gateway webhook arrived.',
        evidence: [p.id],
        proposal: {
          action: 'escalate_to_gateway',
          targetId: null,
          reason: 'Ask the gateway for the payment status.',
        },
        status: 'proposed',
      };
    return {
      ...base,
      rootCause: 'no_fault_found',
      summary: "Nothing in this payment's records looks wrong.",
      evidence: [p.id],
      proposal: { action: 'none', targetId: null, reason: '' },
      status: 'none',
    };
  };

  /** @param {{ method: string, path: string, query?: Record<string,string>, body?: any }} req */
  function handle({ method, path, query = {}, body = {} }) {
    let m;
    const route = `${method} ${path}`;
    if (
      route === 'POST /auth/login' ||
      route === 'POST /auth/register' ||
      route === 'POST /auth/refresh'
    )
      return ok(session(), route === 'POST /auth/register' ? 201 : 200);
    if (route === 'POST /auth/logout') return ok({ loggedOut: true });
    if (route === 'GET /health') return ok({ status: 'ok' });
    if (route === 'GET /payments')
      return page(
        db.payments.map(summary),
        query,
        (p) =>
          (!query.status || p.status === query.status) &&
          (!query.gateway || p.gateway === query.gateway),
      );
    if ((m = path.match(/^\/payments\/([0-9a-f]{24})$/)) && method === 'GET') {
      const p = find(db.payments, m[1]);
      return p ? ok(detail(p)) : fail(404, 'NOT_FOUND', 'Payment not found');
    }
    if (route === 'POST /orders') {
      const o = {
        id: db.nextId(),
        amount: body.amount,
        currency: 'INR',
        receipt: body.receipt ?? null,
        status: 'created',
        createdAt: new Date().toISOString(),
      };
      db.orders.unshift(o);
      return ok(o, 201);
    }
    if ((m = path.match(/^\/orders\/([0-9a-f]{24})\/payments$/)) && method === 'POST') {
      const o = find(db.orders, m[1]);
      if (!o) return fail(404, 'NOT_FOUND', 'Order not found');
      const at = new Date().toISOString();
      const p = {
        id: db.nextId(),
        orderId: o.id,
        gateway: body.gateway,
        amount: o.amount,
        refundedAmount: 0,
        currency: 'INR',
        status: 'pending',
        gatewayPaymentId: `sp_${db.payments.length + 5000}`,
        checkoutUrl: null,
        riskScore: 0.05,
        riskDecision: 'allow',
        riskReasons: [],
        riskModelVersion: 'demo-logreg-1',
        createdAt: at,
        updatedAt: at,
        timeline: [
          { from: null, to: 'created', at },
          { from: 'created', to: 'pending', at },
        ],
      };
      db.payments.unshift(p);
      return ok(summary(p), 201);
    }
    if ((m = path.match(/^\/payments\/([0-9a-f]{24})\/refunds$/)) && method === 'POST') {
      const p = find(db.payments, m[1]);
      if (!p) return fail(404, 'NOT_FOUND', 'Payment not found');
      const left =
        p.amount -
        p.refundedAmount -
        db.refunds
          .filter((/** @type {any} */ r) => r.paymentId === p.id && r.status === 'pending')
          .reduce((/** @type {number} */ t, /** @type {any} */ r) => t + r.amount, 0);
      const amount = body.amount ?? left;
      if (!['captured', 'partially_refunded'].includes(p.status))
        return fail(409, 'INVALID_TRANSITION', `A ${p.status} payment cannot be refunded`);
      if (amount < 1 || amount > left)
        return fail(422, 'REFUND_EXCEEDS_PAYMENT', 'Refund exceeds what is left to refund');
      const r = {
        id: db.nextId(),
        paymentId: p.id,
        amount,
        status: 'pending',
        reason: body.reason ?? null,
        createdAt: new Date().toISOString(),
      };
      db.refunds.unshift(r);
      db.entries.unshift({
        id: db.nextId(),
        reference: p.id,
        key: `refund-reserve:${r.id}`,
        reversalOf: null,
        lines: [
          { account: 'merchant_balance', side: 'debit', amount },
          { account: 'refunds_payable', side: 'credit', amount },
        ],
        createdAt: r.createdAt,
      });
      return ok(r, 202);
    }
    if (route === 'GET /ledger/balances') return ok(balances());
    if (route === 'GET /ledger/entries') return page(db.entries.map(entryView), query);
    if (route === 'GET /api-keys') return ok(db.apiKeys);
    if (route === 'POST /api-keys') {
      const k = {
        id: db.nextId(),
        name: body.name,
        prefix: `ak_${db.nextId().slice(-6)}`,
        createdAt: new Date().toISOString(),
        revoked: false,
      };
      db.apiKeys.unshift(k);
      return ok({ ...k, secret: `${k.prefix}_demo_only_not_a_real_secret` }, 201);
    }
    if ((m = path.match(/^\/api-keys\/([0-9a-f]{24})$/)) && method === 'DELETE') {
      const k = find(db.apiKeys, m[1]);
      if (!k) return fail(404, 'NOT_FOUND', 'API key not found');
      k.revoked = true;
      return ok({ revoked: true });
    }
    if (route === 'GET /webhook-endpoint')
      return ok({ url: db.endpoint.url, secretPrefix: db.endpoint.secretPrefix });
    if (route === 'PUT /webhook-endpoint') {
      db.endpoint.url = body.url;
      return ok({
        url: db.endpoint.url,
        secretPrefix: db.endpoint.secretPrefix,
        secret: body.rotateSecret ? 'whsec_demo_rotated_value' : null,
      });
    }
    if (route === 'GET /webhook-deliveries')
      return page(
        db.deliveries.map(delivery),
        query,
        (d) => !query.status || d.status === query.status,
      );
    if ((m = path.match(/^\/webhook-deliveries\/([0-9a-f]{24})(\/redeliver)?$/))) {
      const d = find(db.deliveries, m[1]);
      if (!d) return fail(404, 'NOT_FOUND', 'Delivery not found');
      if (m[2] && method === 'POST') {
        d.status = 'pending';
        d.nextAttemptAt = new Date(Date.now() + 5000).toISOString();
        return ok(d);
      }
      if (!m[2] && method === 'GET') return ok(d);
    }
    if (route === 'GET /reconciliation/exceptions')
      return ok(
        db.exceptions.filter((/** @type {any} */ e) => e.status === (query.status ?? 'open')),
      );
    if (
      (m = path.match(/^\/reconciliation\/exceptions\/([0-9a-f]{24})\/resolve$/)) &&
      method === 'POST'
    ) {
      const e = find(db.exceptions, m[1]);
      if (!e || e.status !== 'open') return fail(404, 'NOT_FOUND', 'Exception not found');
      Object.assign(e, { status: 'resolved', note: body.note ?? null });
      return ok(e);
    }
    if (route === 'GET /investigations') return ok(db.investigations);
    if (route === 'POST /investigations') {
      const p =
        find(db.payments, body.subjectId) ??
        find(
          db.payments,
          db.refunds.find((/** @type {any} */ r) => r.id === body.subjectId)?.paymentId,
        );
      if (!p) return fail(404, 'NOT_FOUND', 'Payment not found');
      const inv = diagnose(p);
      db.investigations.unshift(inv);
      return ok(inv, 201);
    }
    if ((m = path.match(/^\/investigations\/([0-9a-f]{24})\/decision$/)) && method === 'POST') {
      const inv = find(db.investigations, m[1]);
      if (!inv || inv.status !== 'proposed')
        return fail(404, 'NOT_FOUND', 'No open proposal with that id');
      Object.assign(inv, {
        status: body.decision,
        decidedAt: new Date().toISOString(),
        note: body.note ?? null,
      });
      return ok(inv);
    }
    if (route === 'POST /evidence-packs') {
      const p = find(db.payments, body.paymentId);
      if (!p) return fail(404, 'NOT_FOUND', 'Payment not found');
      const rupees = (/** @type {number} */ v) =>
        `${Math.floor(v / 100)}.${String(v % 100).padStart(2, '0')}`;
      const facts = [
        {
          id: p.id,
          kind: 'payment',
          text: `Payment ${p.id} of INR ${rupees(p.amount)} on ${p.gateway} is ${p.status}; refunded INR ${rupees(p.refundedAmount ?? 0)}.`,
        },
        ...db.refunds
          .filter((/** @type {any} */ r) => r.paymentId === p.id)
          .map((/** @type {any} */ r) => ({
            id: r.id,
            kind: 'refund',
            text: `Refund ${r.id} of INR ${rupees(r.amount)} is ${r.status}.`,
          })),
      ];
      const pack = {
        id: db.nextId(),
        paymentId: p.id,
        reason: body.reason ?? 'general',
        claims: facts.map((f) => ({ text: f.text, cites: [f.id] })),
        facts,
        dropped: 0,
        edited: false,
        status: 'draft',
        exportedAt: null,
        createdAt: new Date().toISOString(),
      };
      db.evidencePacks.unshift(pack);
      return ok(pack, 201);
    }
    if ((m = path.match(/^\/evidence-packs\/([0-9a-f]{24})(\/export)?$/))) {
      const pack = find(db.evidencePacks, m[1]);
      if (!pack) return fail(404, 'NOT_FOUND', 'Evidence pack not found');
      if (!m[2] && method === 'GET') return ok(pack);
      if (!m[2] && method === 'PATCH') {
        if (pack.status !== 'draft')
          return fail(409, 'PACK_EXPORTED', 'An exported pack can no longer be edited');
        const known = new Set(pack.facts.map((/** @type {any} */ f) => f.id));
        const claims = body.claims ?? [];
        if (
          claims.some(
            (/** @type {any} */ c) =>
              c.cites.length === 0 || !c.cites.every((/** @type {string} */ i) => known.has(i)),
          )
        )
          return fail(400, 'UNGROUNDED_CLAIM', 'Every claim must cite facts of this pack');
        Object.assign(pack, { claims, edited: true });
        return ok(pack);
      }
      if (m[2] && method === 'POST') {
        if (pack.claims.length === 0)
          return fail(
            400,
            'EMPTY_PACK',
            'There is nothing to export: add at least one cited claim',
          );
        if (pack.status === 'draft')
          Object.assign(pack, { status: 'exported', exportedAt: new Date().toISOString() });
        const cited = [...new Set(pack.claims.flatMap((/** @type {any} */ c) => c.cites))];
        const markdown = [
          `# Chargeback evidence: payment ${pack.paymentId}`,
          `Dispute reason: ${pack.reason}`,
          '',
          '## Claims',
          ...pack.claims.map(
            (/** @type {any} */ c, /** @type {number} */ i) =>
              `${i + 1}. ${c.text} [${c.cites.join(', ')}]`,
          ),
          '',
          '## Evidence referenced',
          ...cited.map(
            (i) => `- [${i}] ${pack.facts.find((/** @type {any} */ f) => f.id === i)?.text}`,
          ),
          '',
        ].join(String.fromCharCode(10));
        return ok({ ...pack, markdown });
      }
    }
    if (route === 'POST /copilot/ask') {
      const q = String(body.question ?? '').toLowerCase();
      const hit = FAQ.find((f) => f.words.some((w) => q.includes(w)));
      const sentences = hit ? [{ text: hit.text, cites: [hit.id] }] : [];
      return ok({
        answerable: !!hit,
        answer: hit ? hit.text : IDK,
        sentences,
        retrieved: hit ? [hit.id] : [],
        dropped: 0,
      });
    }
    return fail(404, 'NOT_FOUND', 'Route not found');
  }
  return { handle, db };
}
