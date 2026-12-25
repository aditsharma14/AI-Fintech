// What a reconciliation review shows a person: the payment, the figures the gateway reported, and the system's own words.
import { Link } from 'react-router-dom';
import { formatPaise } from '../../lib/money.js';

/** An amount with the currency it is in, when the exception names one: two amounts in two currencies must not look alike. */
export const money = (
  /** @type {number | null} */ v,
  /** @type {string | null | undefined} */ currency,
) => (v === null ? '-' : currency ? `${formatPaise(v)} ${currency}` : formatPaise(v));

/**
 * What the review is about, in words: a refund by the gateway's id, a held capture, a dispute event; anything else by its key.
 * @param {any} e
 */
export const labelOf = (e) =>
  e.reason.startsWith('refund_')
    ? `refund ${e.gatewayRef ?? 'with no gateway id'}`
    : e.reason === 'capture_mismatch'
      ? 'held capture'
      : e.reason === 'dispute_anomaly'
        ? 'dispute event'
        : e.reference;

/** The payment a review is about, as a link a person can open; nothing when it is about no payment. @param {{ e: any }} props */
export function PaymentLink({ e }) {
  if (!e.paymentId) return null;
  return (
    <Link
      className="inline-flex min-h-6 items-center text-info underline"
      to={`/payments/${e.paymentId}`}
    >
      {`Payment ${e.paymentId.slice(-8)}`}
    </Link>
  );
}

/** What we expected and what the gateway reported, side by side, in the units of the table. @param {{ e: any }} props */
export function Figures({ e }) {
  const asked = e.reason.startsWith('refund_') ? 'We asked for' : 'We expected';
  return (
    <ul className="mb-2 text-sm">
      {e.expected !== null && <li>{`${asked} ${money(e.expected, e.expectedCurrency)}`}</li>}
      {e.reports.length > 1
        ? e.reports.map((/** @type {any} */ r, /** @type {number} */ i) => (
            <li
              key={`${r.amount}:${r.currency}`}
            >{`Report ${i + 1} of ${e.reports.length}: the gateway reported ${r.amount === null ? 'no amount' : money(r.amount, r.currency)}`}</li>
          ))
        : e.actual !== null && (
            <li>{`The gateway reported ${money(e.actual, e.actualCurrency)}`}</li>
          )}
      {typeof e.refundable === 'number' && (
        <li>{`Still refundable on this payment: ${money(e.refundable, e.refundableCurrency ?? 'INR')}`}</li>
      )}
    </ul>
  );
}

/** What the person is about to decide on: the payment, both figures and the system's own words. @param {{ target: any }} props */
export function WhatItIs({ target }) {
  if (!target) return null;
  return (
    <>
      <PaymentLink e={target} />
      <Figures e={target} />
      {target.note && <p className="mb-2 text-sm">{target.note}</p>}
    </>
  );
}
