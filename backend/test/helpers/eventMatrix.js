// The table of every payment, refund and dispute state against every gateway event: what is booked, what a person sees, and what the test must observe (audit round 4, item 3).

/** @typedef {'books' | 'books_refund' | 'exception' | 'already' | 'deferred' | 'to_failed' | 'no_money'} Expect */
/** @typedef {{ key: string, expect: Expect, booked: string, sees: string }} Cell */

/** @type {Cell[]} */
export const CELLS = [];
/** @param {string} key @param {Expect} expect @param {string} booked @param {string} sees */
const cell = (key, expect, booked, sees) => CELLS.push({ key, expect, booked, sees });

const NOTHING = 'Nothing';
const LATER =
  'Nothing yet; the event is retried with a growing delay, and a Reconciliation exception opens if it never resolves';
const PAYMENT_STATES = [
  'created',
  'pending',
  'captured',
  'partially_refunded',
  'refunded',
  'failed',
  'expired',
];

// ---- payment state x payment events -------------------------------------------------------------------------------
const CAPTURED = /** @type {const} */ ({
  created: ['deferred', LATER, 'Payment still processing'],
  pending: [
    'books',
    'The capture: Dr gateway_receivable / Cr merchant_balance, fees and GST; order marked paid',
    'Payment captured',
  ],
  captured: ['already', 'Nothing: already booked', 'Nothing new'],
  partially_refunded: ['already', 'Nothing: already booked', 'Nothing new'],
  refunded: ['already', 'Nothing: already booked', 'Nothing new'],
  failed: [
    'books_refund',
    'The money received (Dr gateway_receivable / Cr refunds_payable) and a reserved automatic full refund, in one transaction (D69)',
    'A refund on the payment, marked automatic',
  ],
  expired: [
    'books_refund',
    'The money received and a reserved automatic full refund, in one transaction (D69)',
    'A refund on the payment, marked automatic',
  ],
});
for (const [s, [e, booked, sees]] of Object.entries(CAPTURED))
  cell(`payment:${s} x payment.captured`, /** @type {Expect} */ (e), booked, sees);

for (const s of PAYMENT_STATES) {
  if (s === 'created')
    cell(`payment:${s} x payment.failed`, 'deferred', LATER, 'Payment still processing');
  else if (s === 'pending')
    cell(`payment:${s} x payment.failed`, 'to_failed', 'Nothing: no money moved', 'Payment failed');
  else
    cell(
      `payment:${s} x payment.failed`,
      'no_money',
      'Nothing: a failure moves no money (known-limitations.md)',
      'Nothing new',
    );
}

for (const s of PAYMENT_STATES) {
  if (s === 'created' || s === 'pending')
    cell(`payment:${s} x dispute.opened`, 'deferred', LATER, 'Nothing yet');
  else if (s === 'failed' || s === 'expired')
    cell(
      `payment:${s} x dispute.opened`,
      'exception',
      NOTHING,
      'A dispute_anomaly exception; refunds on the payment stop',
    );
  else
    cell(
      `payment:${s} x dispute.opened`,
      'books',
      'Dr merchant_balance / Cr disputes_held for the disputed amount',
      'The dispute, and less refundable',
    );
}
for (const ev of ['dispute.won', 'dispute.lost'])
  for (const s of PAYMENT_STATES)
    cell(`payment:${s} x ${ev}`, 'deferred', LATER, 'Nothing yet (no such dispute opened)');
for (const s of PAYMENT_STATES) {
  if (s === 'created' || s === 'pending')
    cell(`payment:${s} x refund.processed`, 'deferred', LATER, 'Nothing yet');
  else
    cell(
      `payment:${s} x refund.processed`,
      'exception',
      NOTHING,
      'A refund_unknown exception; refunds on the payment stop',
    );
}

// ---- refund state x refund.processed ------------------------------------------------------------------------------
const REFUND = /** @type {const} */ ({
  pending: [
    [
      'books',
      'Dr refunds_payable / Cr gateway_receivable; the payment moves to partially_refunded or refunded',
      'Refund processed',
    ],
    ['books', 'The same; the gateway id is recorded', 'Refund processed'],
    [
      'exception',
      NOTHING,
      'A refund_mismatch exception; the refund is held out of the retry queue',
    ],
  ],
  unknown: [
    ['books', 'As for pending', 'Refund processed'],
    ['books', 'As for pending', 'Refund processed'],
    [
      'exception',
      NOTHING,
      'A refund_mismatch exception; the refund is held out of the retry queue',
    ],
  ],
  processed: [
    ['already', 'Nothing: already booked', 'Nothing new'],
    ['exception', NOTHING, 'A refund_repeated exception; refunds on the payment stop'],
    ['exception', NOTHING, 'A refund_repeated exception; refunds on the payment stop'],
  ],
  failed: [
    [
      'exception',
      NOTHING,
      'A refund_after_release exception; refunds stop until a person books or dismisses it',
    ],
    ['exception', NOTHING, 'The same exception'],
    ['exception', NOTHING, 'The same exception'],
  ],
});
for (const [s, row] of Object.entries(REFUND))
  ['same id', 'other id', 'wrong amount'].forEach((variant, i) => {
    const [e, booked, sees] = row[i];
    cell(`refund:${s} x refund.processed (${variant})`, /** @type {Expect} */ (e), booked, sees);
  });

// ---- dispute state x dispute events -------------------------------------------------------------------------------
const DISPUTE = /** @type {const} */ ({
  none: [
    ['books', 'Dr merchant_balance / Cr disputes_held', 'The dispute'],
    ['deferred', LATER, 'Nothing yet'],
    ['deferred', LATER, 'Nothing yet'],
  ],
  opened: [
    ['already', 'Nothing: already booked', 'Nothing new'],
    ['books', 'Dr disputes_held / Cr merchant_balance (released)', 'Dispute won'],
    ['books', 'Dr disputes_held / Cr gateway_receivable (given away)', 'Dispute lost'],
  ],
  won: [
    ['already', 'Nothing: already booked', 'Nothing new'],
    ['already', 'Nothing: already booked', 'Nothing new'],
    ['exception', NOTHING, 'A dispute_anomaly exception; refunds on the payment stop'],
  ],
  lost: [
    ['already', 'Nothing: already booked', 'Nothing new'],
    ['exception', NOTHING, 'A dispute_anomaly exception; refunds on the payment stop'],
    ['already', 'Nothing: already booked', 'Nothing new'],
  ],
});
for (const [s, row] of Object.entries(DISPUTE))
  ['dispute.opened', 'dispute.won', 'dispute.lost'].forEach((ev, i) => {
    const [e, booked, sees] = row[i];
    cell(`dispute:${s} x ${ev}`, /** @type {Expect} */ (e), booked, sees);
  });
