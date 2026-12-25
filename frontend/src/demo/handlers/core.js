// Demo handlers for sign-in, payments, the audit log and the ledger, with the views they share.
import { fail, find, notFound, ok, page, summary } from '../http.js';
import { DEMO_SCOPES } from '../seed.js';

/** @typedef {{ db: any, m: RegExpMatchArray, query: Record<string, string>, body: any }} Call */

export const session = (/** @type {any} */ db) => ({
  accessToken: 'demo-access-token',
  user: db.user,
});

/**
 * What the real API returns for a payment's money: pending refunds, disputes held and what is still refundable.
 * @param {any} db
 * @param {any} p
 */
export const withMoney = (db, p) => {
  const refundPending = db.refunds
    .filter((/** @type {any} */ r) => r.paymentId === p.id && r.status === 'pending')
    .reduce((/** @type {number} */ t, /** @type {any} */ r) => t + r.amount, 0);
  const disputedAmount = p.disputedAmount ?? 0;
  const refundableAmount = Math.max(
    0,
    p.amount - p.refundedAmount - refundPending - disputedAmount,
  );
  return {
    ...p,
    refundPending,
    disputedAmount,
    refundableAmount,
    captureHold: p.captureHold ?? null,
  };
};

/** The reason of the open review that stops refunds on a payment, or null. @param {any} db @param {any} p */
const openReview = (db, p) =>
  db.exceptions.find(
    (/** @type {any} */ e) =>
      e.status === 'open' &&
      ((e.reason === 'dispute_anomaly' && e.reference === p.id) ||
        (['refund_unknown', 'refund_after_release', 'refund_repeated'].includes(e.reason) &&
          e.paymentId === p.id)),
  )?.reason ?? null;

/** @param {any} db @param {any} p */
const detail = (db, p) => ({
  ...withMoney(db, p),
  underReview: openReview(db, p) !== null,
  reviewReason: openReview(db, p),
  refunds: db.refunds
    .filter((/** @type {any} */ r) => r.paymentId === p.id)
    .map((/** @type {any} */ { paymentId: _p, ...r }) => ({ held: false, ...r })),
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

export const delivery = (/** @type {any} */ { payload: _p, attemptLog: _a, ...d }) => d;

const CHART = [
  ['customer_clearing', 'liability', 'credit'],
  ['gateway_receivable', 'asset', 'debit'],
  ['merchant_balance', 'liability', 'credit'],
  ['fees_expense', 'expense', 'debit'],
  ['gst_on_fees', 'asset', 'debit'],
  ['refunds_payable', 'liability', 'credit'],
  ['disputes_held', 'liability', 'credit'],
  ['bank', 'asset', 'debit'],
];

/** @param {any} db */
function balances(db) {
  const lines = db.entries.flatMap((/** @type {any} */ e) => e.lines);
  const accounts = CHART.map(([account, type, normalSide]) => {
    const sum = (/** @type {string} */ side) =>
      lines
        .filter((/** @type {any} */ l) => l.account === account && l.side === side)
        .reduce((/** @type {number} */ t, /** @type {any} */ l) => t + l.amount, 0);
    const debit = sum('debit');
    const credit = sum('credit');
    return {
      account,
      type,
      normalSide,
      debit,
      credit,
      balance: normalSide === 'debit' ? debit - credit : credit - debit,
    };
  });
  const totalDebit = accounts.reduce((t, a) => t + a.debit, 0);
  const totalCredit = accounts.reduce((t, a) => t + a.credit, 0);
  return {
    currency: 'INR',
    accounts,
    totalDebit,
    totalCredit,
    balanced: totalDebit === totalCredit,
  };
}

export const auth = {
  /** @param {Call} c @param {number} status */
  session: ({ db }, status = 200) => ok(session(db), status),
  logout: () => ok({ loggedOut: true }),
  health: () => ok({ status: 'ok' }),
  ready: () => ok({ status: 'ready', mongo: 'ok' }),
};

export const payments = {
  /** @param {Call} c */
  list: ({ db, query }) =>
    page(
      db.payments.map((/** @type {any} */ p) => summary(withMoney(db, p))),
      query,
      (p) =>
        (!query.status || p.status === query.status) &&
        (!query.gateway || p.gateway === query.gateway) &&
        (!query.orderId || p.orderId === query.orderId),
    ),
  /** @param {Call} c */
  get: ({ db, m }) => {
    const p = find(db.payments, m[1]);
    return p ? ok(detail(db, p)) : notFound('Payment');
  },
  /** @param {Call} c */
  createOrder: ({ db, body }) => {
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
  },
  /** @param {Call} c */
  pay: ({ db, m, body }) => {
    const o = find(db.orders, m[1]);
    if (!o) return notFound('Order');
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
    return ok(summary(withMoney(db, p)), 201);
  },
  /** @param {Call} c */
  refund: ({ db, m, body }) => {
    const p = find(db.payments, m[1]);
    if (!p) return notFound('Payment');
    const left = withMoney(db, p).refundableAmount;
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
      held: false,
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
  },
};

export const DEFAULT_SCOPES = DEMO_SCOPES;

/**
 * Records an administrative action, newest first (the demo's stand-in for the audit log).
 * @param {any} db
 * @param {string} action
 * @param {string} id
 * @param {{ before: unknown, after: unknown }} change
 */
export function note(db, action, id, { before, after }) {
  db.audit.unshift({
    id: db.nextId(),
    actor: { kind: 'user', id: db.user.id },
    action,
    target: { type: action.split('.')[0], id },
    before,
    after,
    createdAt: new Date().toISOString(),
  });
}

export const audit = {
  /** @param {Call} c */
  list: ({ db, query }) => page(db.audit, query),
};

export const ledger = {
  /** @param {Call} c */
  balances: ({ db }) => ok(balances(db)),
  /** @param {Call} c */
  entries: ({ db, query }) => page(db.entries.map(entryView), query),
};
