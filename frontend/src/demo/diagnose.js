// The demo's stand-in for the investigation agent: a fixed rule per situation, same report shape as the live one.

/**
 * @typedef
 * {{ rootCause: string, summary: string, evidence: string[], proposal: { action: string, targetId: string | null, reason: string },
 *     status: string }}
 * Verdict
 */

const NO_ACTION = { action: 'none', targetId: null, reason: '' };

/** @param {any} p @returns {Verdict} */
const failed = (p) => ({
  rootCause: 'gateway_rejected',
  summary: 'The gateway declined this payment; it never captured.',
  evidence: [p.id],
  proposal: NO_ACTION,
  status: 'none',
});

/** @param {any} dead @returns {Verdict} */
const deadDelivery = (dead) => ({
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
});

/** @param {any} ex @returns {Verdict} */
const reconException = (ex) => ({
  rootCause: 'settlement_mismatch',
  summary: `Reconciliation flagged ${ex.reason.replaceAll('_', ' ')} for this payment.`,
  evidence: [ex.id],
  proposal: {
    action: 'review_recon_exception',
    targetId: ex.id,
    reason: 'Compare the settlement row with the ledger.',
  },
  status: 'proposed',
});

/** @param {any} p @returns {Verdict} */
const stalePending = (p) => ({
  rootCause: 'awaiting_gateway_confirmation',
  summary: 'The payment has been pending for a long time and no gateway webhook arrived.',
  evidence: [p.id],
  proposal: {
    action: 'escalate_to_gateway',
    targetId: null,
    reason: 'Ask the gateway for the payment status.',
  },
  status: 'proposed',
});

/** @param {any} p @returns {Verdict} */
const healthy = (p) => ({
  rootCause: 'no_fault_found',
  summary: "Nothing in this payment's records looks wrong.",
  evidence: [p.id],
  proposal: NO_ACTION,
  status: 'none',
});

/** @param {any} db @param {any} p */
export function diagnose(db, p) {
  const dead = db.deliveries.find(
    (/** @type {any} */ d) => d.paymentId === p.id && d.status === 'dead',
  );
  const ex = db.exceptions.find(
    (/** @type {any} */ x) => x.reference === p.id && x.status === 'open',
  );
  const stale = p.status === 'pending' && Date.now() - Date.parse(p.createdAt) > 300_000;
  const verdict =
    (p.status === 'failed' && failed(p)) ||
    (dead && deadDelivery(dead)) ||
    (ex && reconException(ex)) ||
    (stale && stalePending(p)) ||
    healthy(p);
  return {
    id: db.nextId(),
    subjectType: 'payment',
    subjectId: p.id,
    paymentId: p.id,
    steps: 4,
    decidedAt: null,
    note: null,
    createdAt: new Date().toISOString(),
    ...verdict,
  };
}
