// Demo handlers for reconciliation reviews, investigations and evidence packs.
import { diagnose } from '../diagnose.js';
import { fail, find, notFound, ok } from '../http.js';

/** @typedef {import('./core.js').Call} Call */

const HOLD_OUTCOMES = /** @type {Record<string, string[]>} */ ({
  capture_mismatch: ['customer_refunded_at_gateway', 'not_charged', 'recorded_elsewhere'],
  refund_mismatch: ['settle', 'release', 'book_gateway_amount', 'recorded_elsewhere'],
  refund_after_release: ['book_refund', 'not_refunded', 'recorded_elsewhere'],
  refund_unknown: ['book_external_refund', 'not_refunded', 'recorded_elsewhere'],
  refund_repeated: ['book_external_refund', 'not_refunded', 'recorded_elsewhere'],
});

/** An exception as the API shows it: every field present, empty when it does not apply. @param {any} e */
const exceptionView = (e) => ({
  outcome: null,
  paymentId: null,
  expectedCurrency: null,
  actualCurrency: null,
  gatewayRef: null,
  refundable: null,
  refundableCurrency: null,
  reports: [{ amount: e.actual ?? null, currency: e.actualCurrency ?? null }],
  ...e,
});

export const recon = {
  /** @param {Call} c */
  list: ({ db, query }) =>
    ok(
      db.exceptions
        .filter((/** @type {any} */ e) => e.status === (query.status ?? 'open'))
        .map(exceptionView),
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
    return ok(exceptionView(e));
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
