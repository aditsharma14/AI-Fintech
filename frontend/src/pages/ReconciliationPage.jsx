// Reconciliation page: open exceptions from the three-way match (settlement file vs ledger vs bank) and a resolve action.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { useSubmission } from '../lib/submission.js';
import { api, mutate } from '../api/client.js';
import { formatPaise } from '../lib/money.js';
import {
  Dialog,
  Field,
  buttonClass,
  inputClass,
  EmptyState,
  ErrorState,
  ErrorText,
  Loading,
  Page,
  ResponsiveTable,
} from '../components/ui.jsx';
import { route } from '../api/routes.js';

const REASONS = {
  missing_in_settlement: 'In our ledger, missing from the gateway file',
  missing_in_ledger: 'In the gateway file, not captured in our ledger',
  duplicate_row: 'Duplicate row in the gateway file',
  amount_mismatch: 'Amount differs from the gateway file',
  fee_mismatch: 'Fee or GST differs from the gateway file',
  bank_total_mismatch: 'Bank credit differs from the file total',
  partial_settlement: 'Paid in part: the remainder is still owed by the gateway',
  capture_mismatch:
    'Gateway reported a capture that does not match our payment; held, money may have moved',
  refund_mismatch:
    'Gateway reported a refund that does not match ours; not settled, money may have moved',
  dispute_anomaly:
    'A dispute event could not be booked; refunds on this payment are stopped until you resolve this',
  webhook_dead:
    'A gateway event could not be applied after repeated tries; check the payment against the gateway',
  refund_after_release:
    'The gateway confirmed a refund we had released or seen rejected; refunds on this payment are stopped until you decide',
  refund_unknown:
    'The gateway reports a refund that none of ours match; refunds on this payment are stopped until you check it',
  refund_repeated:
    'The gateway reports a refund again with another id or other figures; refunds on this payment are stopped until you check it',
  capture_after_manual_refund:
    'A correct capture arrived after you recorded the customer was refunded at the gateway; nothing was booked or refunded, check the gateway',
  chargeback_unbooked: 'Chargeback taken by the gateway, not booked in our ledger',
};

/** An amount with the currency it is in, when the exception names one: two amounts in two currencies must not look alike. */
const money = (
  /** @type {number | null} */ v,
  /** @type {string | null | undefined} */ currency,
) => (v === null ? '-' : currency ? `${formatPaise(v)} ${currency}` : formatPaise(v));

/**
 * What the review is about, in words: a refund by the gateway's id, a held capture, a dispute event; anything else by its key.
 * @param {any} e
 */
const labelOf = (e) =>
  e.reason.startsWith('refund_')
    ? `refund ${e.gatewayRef ?? 'with no gateway id'}`
    : e.reason === 'capture_mismatch'
      ? 'held capture'
      : e.reason === 'dispute_anomaly'
        ? 'dispute event'
        : e.reference;

/** The payment a review is about, as a link a person can open; nothing when it is about no payment. @param {{ e: any }} props */
function PaymentLink({ e }) {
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
function Figures({ e }) {
  const asked = e.reason.startsWith('refund_') ? 'We asked for' : 'We expected';
  return (
    <ul className="mb-2 text-sm">
      {e.expected !== null && <li>{`${asked} ${money(e.expected, e.expectedCurrency)}`}</li>}
      {e.actual !== null && <li>{`The gateway reported ${money(e.actual, e.actualCurrency)}`}</li>}
      {typeof e.refundable === 'number' && (
        <li>{`Still refundable on this payment: ${money(e.refundable, e.refundableCurrency ?? 'INR')}`}</li>
      )}
    </ul>
  );
}

/** What a person can decide for a hold, and what it does. Anything else takes a note only. */
const OUTCOMES = /** @type {Record<string, Array<[string, string]>>} */ ({
  capture_mismatch: [
    ['customer_refunded_at_gateway', 'The customer was refunded at the gateway'],
    ['not_charged', 'The customer was not charged'],
    ['recorded_elsewhere', 'Charged another way, handled outside this system: book nothing'],
  ],
  refund_mismatch: [
    ['settle', 'The gateway refunded what we asked: book the refund'],
    ['release', 'The gateway did not refund: release the reservation'],
    ['book_gateway_amount', 'The gateway refunded another amount: book what it refunded'],
    ['recorded_elsewhere', 'Refunded in another currency or way, handled outside: book nothing'],
  ],
  refund_after_release: [
    ['book_refund', 'The gateway really refunded it: book the amount it refunded'],
    ['not_refunded', 'The gateway did not refund: nothing to book'],
    ['recorded_elsewhere', 'Handled outside this system: book nothing'],
  ],
  refund_unknown: [
    ['book_external_refund', 'The gateway really made this refund: record it'],
    ['not_refunded', 'The gateway did not refund: nothing to book'],
    [
      'recorded_elsewhere',
      'It was made but cannot be booked here (another currency, or more than the payment can take): book nothing',
    ],
  ],
  refund_repeated: [
    ['book_external_refund', 'The gateway really made this second refund: record it'],
    ['not_refunded', 'The gateway did not refund again: nothing to book'],
    ['recorded_elsewhere', 'It was made but cannot be booked here: book nothing'],
  ],
});
const OUTCOME_HELP = /** @type {Record<string, string>} */ ({
  capture_mismatch:
    'This books no money. It closes the payment, so the order can be paid again, and ends the hold.',
  refund_mismatch:
    'Settle books the refund as requested. Release cancels it and makes the money refundable again. The third books the amount the gateway says it refunded (same currency only) and frees the rest.',
  refund_after_release:
    'Book refund puts the refund back at the amount the gateway made, if the payment can still take it and the currency matches. The other two book nothing.',
  refund_unknown:
    "Record it books the refund at the gateway's id and amount, if the payment can still take it. It is never sent to the gateway again. The other choice books nothing.",
  refund_repeated:
    "Record it books the second refund at the gateway's id and amount, if the payment can still take it. The other choice books nothing.",
});

/** What the person is about to decide on: the payment, both figures and the system's own words. @param {{ target: any }} props */
function WhatItIs({ target }) {
  if (!target) return null;
  return (
    <>
      <PaymentLink e={target} />
      <Figures e={target} />
      {target.note && <p className="mb-2 text-sm">{target.note}</p>}
    </>
  );
}

/** @param {{ target: any, onClose: () => void, onDone: () => void }} props */
function ResolveDialog({ target, onClose, onDone }) {
  const [note, setNote] = useState('');
  const [outcome, setOutcome] = useState('');
  const choices = target ? OUTCOMES[target.reason] : undefined;
  const sub = useSubmission();
  const resolve = useMutation({
    mutationFn: () => {
      const body = { note: note.trim(), ...(choices ? { outcome } : {}) };
      return mutate(route('/reconciliation/exceptions/{id}/resolve', { id: target.id }), body, {
        key: sub.keyFor({ id: target.id, ...body }),
      });
    },
    onSettled: (_d, err) => sub.finish(!err),
    onSuccess: () => {
      setNote('');
      setOutcome('');
      onDone();
    },
  });
  const ready = note.trim() !== '' && (!choices || outcome !== '');
  return (
    <Dialog
      open={target !== null}
      title={target ? `Resolve ${labelOf(target)}` : 'Resolve exception'}
      onClose={onClose}
    >
      <p className="mb-2 text-sm">Say why this is closed. The note stays on the record.</p>
      <WhatItIs target={target} />
      {choices && <p className="mb-2 text-sm">{OUTCOME_HELP[target.reason]}</p>}
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && sub.start()) resolve.mutate();
        }}
      >
        {choices && (
          <Field label="Outcome">
            {(p) => (
              <select
                {...p}
                className={`${inputClass} w-full`}
                value={outcome}
                onChange={(e) => setOutcome(e.target.value)}
              >
                <option value="">Choose…</option>
                {choices.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        <Field label="Note">
          {(p) => (
            <textarea
              {...p}
              className={`${inputClass} w-full`}
              rows={3}
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
        </Field>
        <button className={buttonClass} disabled={resolve.isPending || !ready}>
          Resolve with note
        </button>
        <ErrorText error={resolve.error} />
      </form>
    </Dialog>
  );
}

export function ReconciliationPage() {
  const { canWrite } = useAuth();
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['recon-exceptions'],
    queryFn: () => api('/reconciliation/exceptions?status=open'),
  });
  const [target, setTarget] = useState(/** @type {any} */ (null));
  return (
    <Page title="Reconciliation">
      <ResolveDialog
        target={target}
        onClose={() => setTarget(null)}
        onDone={() => {
          setTarget(null);
          client.invalidateQueries({ queryKey: ['recon-exceptions'] });
          client.invalidateQueries({ queryKey: ['payment'] });
        }}
      />
      {list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.isPending ? (
        <Loading label="Loading exceptions…" />
      ) : list.data.length === 0 ? (
        <EmptyState
          title="No open exceptions."
          hint="Every settlement line matched the ledger and the bank."
        />
      ) : (
        <ResponsiveTable
          caption="Open reconciliation exceptions"
          rows={list.data}
          rowKey={(e) => e.id}
          columns={[
            { key: 'date', header: 'Date' },
            { key: 'gateway', header: 'Gateway' },
            {
              key: 'reason',
              header: 'Reason',
              render: (e) => REASONS[/** @type {keyof typeof REASONS} */ (e.reason)] ?? e.reason,
            },
            {
              key: 'reference',
              header: 'Reference',
              render: (e) => (
                <span id={`ref-${e.id}`} className="text-xs" title={e.reference}>
                  <span className="font-mono">{labelOf(e)}</span> <PaymentLink e={e} />
                </span>
              ),
            },
            {
              key: 'expected',
              header: 'Expected',
              render: (e) => money(e.expected, e.expectedCurrency),
            },
            { key: 'actual', header: 'Actual', render: (e) => money(e.actual, e.actualCurrency) },
            ...(!canWrite
              ? []
              : [
                  {
                    key: 'action',
                    header: 'Action',
                    render: (/** @type {any} */ e) => (
                      <button
                        className="min-h-6 min-w-6 px-1 text-info underline"
                        aria-label={`Resolve ${labelOf(e)}${e.paymentId ? ` on payment ${e.paymentId.slice(-8)}` : ''}`}
                        onClick={() => setTarget(e)}
                      >
                        Resolve
                      </button>
                    ),
                  },
                ]),
          ]}
        />
      )}
    </Page>
  );
}
