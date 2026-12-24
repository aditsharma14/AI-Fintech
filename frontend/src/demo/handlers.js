// Route handlers of the demo API. Each takes the in-memory db and the request and returns { status, body }.
import { diagnose } from './diagnose.js';
import { fail, find, notFound, ok, page, summary } from './http.js';
import { DEMO_SCOPES } from './seed.js';

/** @typedef {{ db: any, m: RegExpMatchArray, query: Record<string, string>, body: any }} Call */

const session = (/** @type {any} */ db) => ({ accessToken: 'demo-access-token', user: db.user });

/** What the real API returns for a payment's money: pending refunds, disputes held and what is still refundable. @param {any} db @param {any} p */
const withMoney = (db, p) => {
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

const delivery = (/** @type {any} */ { payload: _p, attemptLog: _a, ...d }) => d;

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

const DEFAULT_SCOPES = DEMO_SCOPES;

/** Records an administrative action, newest first (the demo's stand-in for the audit log). @param {any} db @param {string} action @param {string} id @param {{ before: unknown, after: unknown }} change */
function note(db, action, id, { before, after }) {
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

/** @param {any} d */
const disputeView = ({ paymentId: _p, ...d }) => ({
  ...d,
  paymentId: _p,
  heldAmount: d.status === 'opened' ? d.amount : 0,
});

export const disputes = {
  /** @param {Call} c */
  list: ({ db, query }) => {
    const rows = db.disputes
      .filter((/** @type {any} */ d) => !query.status || d.status === query.status)
      .map(disputeView);
    const totalHeld = rows.reduce(
      (/** @type {number} */ t, /** @type {any} */ d) => t + d.heldAmount,
      0,
    );
    const limit = Math.min(Number(query.limit) || 20, 100);
    const after = query.cursor
      ? rows.findIndex((/** @type {any} */ r) => r.id === query.cursor) + 1
      : 0;
    const items = rows.slice(after, after + limit);
    return ok(items, 200, {
      nextCursor: rows.length > after + limit ? items[items.length - 1].id : null,
      limit,
      totalHeld,
    });
  },
  /** @param {Call} c */
  get: ({ db, m }) => {
    const d = find(db.disputes, m[1]);
    if (!d) return notFound('Dispute');
    const p = find(db.payments, d.paymentId);
    return ok({
      ...disputeView(d),
      payment: p && {
        id: p.id,
        status: p.status,
        currency: p.currency,
        amount: p.amount,
        refundedAmount: p.refundedAmount,
        disputedAmount: p.disputedAmount ?? 0,
        refundableAmount: withMoney(db, p).refundableAmount,
      },
    });
  },
};

export const keys = {
  /** @param {Call} c */
  list: ({ db }) => ok(db.apiKeys),
  /** @param {Call} c */
  create: ({ db, body }) => {
    const k = {
      id: db.nextId(),
      name: body.name,
      prefix: `ak_${db.nextId().slice(-6)}`,
      scopes: body.scopes ?? DEFAULT_SCOPES,
      createdAt: new Date().toISOString(),
      revoked: false,
      expiresAt: null,
    };
    db.apiKeys.unshift(k);
    note(db, 'api_key.create', k.id, { before: null, after: { name: k.name, scopes: k.scopes } });
    return ok({ ...k, secret: `${k.prefix}_demo_only_not_a_real_secret` }, 201);
  },
  /** @param {Call} c */
  rotate: ({ db, m, body }) => {
    const old = find(db.apiKeys, m[1]);
    if (!old || old.revoked) return notFound('API key');
    const overlap = body.overlapSeconds ?? 86400;
    const fresh = {
      ...old,
      id: db.nextId(),
      prefix: `ak_${db.nextId().slice(-6)}`,
      expiresAt: null,
    };
    old.expiresAt = new Date(Date.now() + overlap * 1000).toISOString();
    db.apiKeys.unshift(fresh);
    note(db, 'api_key.rotate', old.id, {
      before: { expiresAt: null },
      after: { expiresAt: old.expiresAt },
    });
    return ok(
      { ...fresh, secret: `${fresh.prefix}_demo_only_not_a_real_secret`, replaces: old.id },
      201,
    );
  },
  /** @param {Call} c */
  revoke: ({ db, m }) => {
    const k = find(db.apiKeys, m[1]);
    if (!k) return notFound('API key');
    k.revoked = true;
    note(db, 'api_key.revoke', k.id, { before: { revoked: false }, after: { revoked: true } });
    return ok({ revoked: true });
  },
};

export const webhooks = {
  /** @param {Call} c */
  endpoint: ({ db }) => ok({ url: db.endpoint.url, secretPrefix: db.endpoint.secretPrefix }),
  /** @param {Call} c */
  setEndpoint: ({ db, body }) => {
    db.endpoint.url = body.url;
    return ok({
      url: db.endpoint.url,
      secretPrefix: db.endpoint.secretPrefix,
      secret: body.rotateSecret ? 'whsec_demo_rotated_value' : null,
    });
  },
  /** @param {Call} c */
  deliveries: ({ db, query }) =>
    page(db.deliveries.map(delivery), query, (d) => !query.status || d.status === query.status),
  /** @param {Call} c */
  delivery: ({ db, m }) => {
    const d = find(db.deliveries, m[1]);
    return d ? ok(d) : notFound('Delivery');
  },
  /** @param {Call} c */
  redeliver: ({ db, m }) => {
    const d = find(db.deliveries, m[1]);
    if (!d) return notFound('Delivery');
    d.status = 'pending';
    d.nextAttemptAt = new Date(Date.now() + 5000).toISOString();
    return ok(d);
  },
};

const HOLD_OUTCOMES = /** @type {Record<string, string[]>} */ ({
  capture_mismatch: ['customer_refunded_at_gateway', 'not_charged', 'recorded_elsewhere'],
  refund_mismatch: ['settle', 'release', 'book_gateway_amount', 'recorded_elsewhere'],
  refund_after_release: ['book_refund', 'not_refunded', 'recorded_elsewhere'],
  refund_unknown: ['book_external_refund', 'not_refunded', 'recorded_elsewhere'],
  refund_repeated: ['book_external_refund', 'not_refunded', 'recorded_elsewhere'],
});

export const recon = {
  /** @param {Call} c */
  list: ({ db, query }) =>
    ok(
      db.exceptions
        .filter((/** @type {any} */ e) => e.status === (query.status ?? 'open'))
        .map((/** @type {any} */ e) => ({ outcome: null, ...e })),
    ),
  /** @param {Call} c */
  resolve: ({ db, m, body }) => {
    const e = find(db.exceptions, m[1]);
    if (!e || e.status !== 'open') return notFound('Exception');
    const choices = HOLD_OUTCOMES[e.reason];
    if (choices && !choices.includes(body.outcome))
      return fail(400, 'OUTCOME_REQUIRED', `Choose an outcome: ${choices.join(' or ')}`);
    Object.assign(e, {
      status: 'resolved',
      note: body.note ?? null,
      outcome: body.outcome ?? null,
    });
    return ok(e);
  },
};

export const investigations = {
  /** @param {Call} c */
  list: ({ db }) => ok(db.investigations),
  /** @param {Call} c */
  open: ({ db, body }) => {
    const refundPayment = db.refunds.find(
      (/** @type {any} */ r) => r.id === body.subjectId,
    )?.paymentId;
    const p = find(db.payments, body.subjectId) ?? find(db.payments, refundPayment);
    if (!p) return notFound('Payment');
    const inv = diagnose(db, p);
    db.investigations.unshift(inv);
    return ok(inv, 201);
  },
  /** @param {Call} c */
  decide: ({ db, m, body }) => {
    const inv = find(db.investigations, m[1]);
    if (!inv || inv.status !== 'proposed')
      return fail(404, 'NOT_FOUND', 'No open proposal with that id');
    Object.assign(inv, {
      status: body.decision,
      decidedAt: new Date().toISOString(),
      note: body.note ?? null,
    });
    return ok(inv);
  },
};

const rupees = (/** @type {number} */ v) =>
  `${Math.floor(v / 100)}.${String(v % 100).padStart(2, '0')}`;

/** The numbered facts of a payment: the payment itself and each of its refunds. @param {any} db @param {any} p */
const factsOf = (db, p) => [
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

/** @param {any} pack */
function exportMarkdown(pack) {
  const cited = [...new Set(pack.claims.flatMap((/** @type {any} */ c) => c.cites))];
  return [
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
    ...cited.map((i) => `- [${i}] ${pack.facts.find((/** @type {any} */ f) => f.id === i)?.text}`),
    '',
  ].join(String.fromCharCode(10));
}

export const evidence = {
  /** @param {Call} c */
  create: ({ db, body }) => {
    const p = find(db.payments, body.paymentId);
    if (!p) return notFound('Payment');
    const facts = factsOf(db, p);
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
  },
  /** @param {Call} c */
  get: ({ db, m }) => {
    const pack = find(db.evidencePacks, m[1]);
    return pack ? ok(pack) : notFound('Evidence pack');
  },
  /** @param {Call} c */
  edit: ({ db, m, body }) => {
    const pack = find(db.evidencePacks, m[1]);
    if (!pack) return notFound('Evidence pack');
    if (pack.status !== 'draft')
      return fail(409, 'PACK_EXPORTED', 'An exported pack can no longer be edited');
    const known = new Set(pack.facts.map((/** @type {any} */ f) => f.id));
    const claims = body.claims ?? [];
    const grounded = (/** @type {any} */ c) =>
      c.cites.length > 0 && c.cites.every((/** @type {string} */ i) => known.has(i));
    if (!claims.every(grounded))
      return fail(400, 'UNGROUNDED_CLAIM', 'Every claim must cite facts of this pack');
    Object.assign(pack, { claims, edited: true });
    return ok(pack);
  },
  /** @param {Call} c */
  export: ({ db, m }) => {
    const pack = find(db.evidencePacks, m[1]);
    if (!pack) return notFound('Evidence pack');
    if (pack.claims.length === 0)
      return fail(400, 'EMPTY_PACK', 'There is nothing to export: add at least one cited claim');
    if (pack.status === 'draft')
      Object.assign(pack, { status: 'exported', exportedAt: new Date().toISOString() });
    return ok({ ...pack, markdown: exportMarkdown(pack) });
  },
};

/** Where a mailed link points in the demo: the page itself, under the build's base path. @param {string} path */
const BASE = String(/** @type {any} */ (import.meta).env?.BASE_URL ?? '/').replace(/\/$/, '');
const demoLink = (/** @type {string} */ path) =>
  `${globalThis.location?.origin ?? ''}${BASE}${path}`;

/** The demo has no mail: the "sent" message is kept where the forgot-password page can show it. @param {string} to @param {string} link @param {string} path the in-app route, so the demo can open it without a reload (a reload would wipe the in-memory API) */
const mail = (to, link, path) => {
  const box = /** @type {any} */ (globalThis);
  box.__demoMailbox = [...(box.__demoMailbox ?? []), { to, link, path }];
};

const memberView = (/** @type {any} */ m) => ({
  id: m.id,
  email: m.email,
  role: m.role,
  createdAt: m.createdAt,
});
const inviteView = (/** @type {any} */ i) => ({
  id: i.id,
  email: i.email,
  role: i.role,
  expiresAt: i.expiresAt,
  createdAt: i.createdAt,
});

export const orders = {
  /** @param {Call} c */
  list: ({ db, query }) => page(db.orders, query),
  /** @param {Call} c */
  get: ({ db, m }) => {
    const o = find(db.orders, m[1]);
    return o ? ok(o) : notFound('Order');
  },
};

export const team = {
  /** @param {Call} c */
  list: ({ db }) =>
    ok({ members: db.members.map(memberView), invites: db.invites.map(inviteView) }),
  /** @param {Call} c */
  invite: ({ db, body }) => {
    const email = String(body.email).toLowerCase();
    if (db.members.some((/** @type {any} */ x) => x.email === email))
      return fail(409, 'ALREADY_MEMBER', 'That address is already on the team');
    db.invites = db.invites.filter((/** @type {any} */ i) => i.email !== email);
    const now = Date.now();
    const i = {
      id: db.nextId(),
      email,
      role: body.role,
      token: `invite-${db.nextId()}`,
      expiresAt: new Date(now + 7 * 86400_000).toISOString(),
      createdAt: new Date(now).toISOString(),
    };
    db.invites.unshift(i);
    note(db, 'team.invite', i.id, { before: null, after: { email, role: i.role } });
    return ok({ ...inviteView(i), token: i.token }, 201);
  },
  /** @param {Call} c */
  revokeInvite: ({ db, m }) => {
    const i = find(db.invites, m[1]);
    if (!i) return notFound('Invitation');
    db.invites = db.invites.filter((/** @type {any} */ x) => x.id !== i.id);
    return ok({ revoked: true });
  },
  /** @param {Call} c */
  setRole: ({ db, m, body }) => {
    const x = find(db.members, m[1]);
    if (!x) return notFound('Member');
    const owners = db.members.filter((/** @type {any} */ y) => y.role === 'owner');
    if (x.role === 'owner' && owners.length === 1 && body.role !== 'owner')
      return fail(409, 'LAST_OWNER', 'A team needs at least one owner');
    note(db, 'team.role', x.id, { before: { role: x.role }, after: { role: body.role } });
    x.role = body.role;
    return ok(memberView(x));
  },
  /** @param {Call} c */
  remove: ({ db, m }) => {
    const x = find(db.members, m[1]);
    if (!x) return notFound('Member');
    const owners = db.members.filter((/** @type {any} */ y) => y.role === 'owner');
    if (x.role === 'owner' && owners.length === 1)
      return fail(409, 'LAST_OWNER', 'A team needs at least one owner');
    db.members = db.members.filter((/** @type {any} */ y) => y.id !== x.id);
    note(db, 'team.remove', x.id, { before: { email: x.email }, after: null });
    return ok({ removed: true });
  },
};

const invalidInvite = () => fail(400, 'INVITE_INVALID', 'This invitation is not valid');

export const access = {
  /** @param {Call} c */
  lookup: ({ db, body }) => {
    const i = db.invites.find((/** @type {any} */ x) => x.token === body.token);
    return i
      ? ok({ email: i.email, role: i.role, businessName: 'Demo Merchant' })
      : invalidInvite();
  },
  /** @param {Call} c */
  accept: ({ db, body }) => {
    const i = db.invites.find((/** @type {any} */ x) => x.token === body.token);
    if (!i) return invalidInvite();
    db.invites = db.invites.filter((/** @type {any} */ x) => x.id !== i.id);
    const member = {
      id: db.nextId(),
      email: i.email,
      role: i.role,
      password: body.password,
      createdAt: new Date().toISOString(),
    };
    db.members.push(member);
    return ok(
      {
        accessToken: 'demo-access-token',
        user: {
          id: member.id,
          email: member.email,
          role: member.role,
          merchantId: db.user.merchantId,
        },
      },
      201,
    );
  },
  /** @param {Call} c */
  change: ({ db, body }) => {
    if (body.currentPassword !== db.password)
      return fail(422, 'INVALID_CURRENT_PASSWORD', 'The current password is not right');
    db.password = body.newPassword;
    return ok(session(db));
  },
  /** @param {Call} c */
  forgot: ({ db, body }) => {
    const email = String(body.email).toLowerCase();
    if (db.members.some((/** @type {any} */ x) => x.email === email)) {
      const token = `reset-${db.nextId()}`;
      db.resets.push(token);
      mail(email, demoLink(`/reset-password?token=${token}`), `/reset-password?token=${token}`);
    }
    return ok({ requested: true }, 202);
  },
  /** @param {Call} c */
  reset: ({ db, body }) => {
    if (!db.resets.includes(body.token))
      return fail(400, 'RESET_INVALID', 'This reset link is not valid');
    db.resets = db.resets.filter((/** @type {string} */ t) => t !== body.token);
    db.password = body.password;
    return ok({ reset: true });
  },
};
