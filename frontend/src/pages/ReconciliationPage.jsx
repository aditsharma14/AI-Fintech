// Reconciliation page: open exceptions from the three-way match (settlement file vs ledger vs bank) and a resolve action.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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

const money = (/** @type {number | null} */ v) => (v === null ? '-' : formatPaise(v));

/** What a person can decide for a hold, and what it does. Anything else takes a note only. */
const OUTCOMES = /** @type {Record<string, Array<[string, string]>>} */ ({
  capture_mismatch: [
    ['customer_refunded_at_gateway', 'The customer was refunded at the gateway'],
    ['not_charged', 'The customer was not charged'],
  ],
  refund_mismatch: [
    ['settle', 'The gateway refunded what we asked: book the refund'],
    ['release', 'The gateway did not refund: release the reservation'],
  ],
  refund_after_release: [
    ['book_refund', 'The gateway really refunded it: book the refund'],
    ['not_refunded', 'The gateway did not refund: nothing to book'],
    ['recorded_elsewhere', 'Handled outside this system: book nothing'],
  ],
});
const OUTCOME_HELP = /** @type {Record<string, string>} */ ({
  capture_mismatch:
    'This books no money. It closes the payment, so the order can be paid again, and ends the hold.',
  refund_mismatch:
    'Settle books the refund as requested. Release cancels it and makes the money refundable again.',
  refund_after_release:
    'Book refund puts the refund back and books it, if the payment can still take it. The other two book nothing.',
});

/** @param {{ target: any, onClose: () => void, onDone: () => void }} props */
function ResolveDialog({ target, onClose, onDone }) {
  const [note, setNote] = useState('');
  const [outcome, setOutcome] = useState('');
  const choices = target ? OUTCOMES[target.reason] : undefined;
  const resolve = useMutation({
    mutationFn: () =>
      mutate(`/reconciliation/exceptions/${target.id}/resolve`, {
        note: note.trim(),
        ...(choices ? { outcome } : {}),
      }),
    onSuccess: () => {
      setNote('');
      setOutcome('');
      onDone();
    },
  });
  const ready = note.trim() !== '' && (!choices || outcome !== '');
  return (
    <Dialog open={target !== null} title="Resolve exception" onClose={onClose}>
      <p className="mb-2 text-sm">Say why this is closed. The note stays on the record.</p>
      {choices && <p className="mb-2 text-sm">{OUTCOME_HELP[target.reason]}</p>}
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) resolve.mutate();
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
                <span id={`ref-${e.id}`} className="font-mono text-xs">
                  {e.reference}
                </span>
              ),
            },
            { key: 'expected', header: 'Expected', render: (e) => money(e.expected) },
            { key: 'actual', header: 'Actual', render: (e) => money(e.actual) },
            {
              key: 'action',
              header: 'Action',
              render: (e) => (
                <button
                  className="min-h-6 min-w-6 px-1 text-info underline"
                  aria-describedby={`ref-${e.id}`}
                  onClick={() => setTarget(e)}
                >
                  Resolve
                </button>
              ),
            },
          ]}
        />
      )}
    </Page>
  );
}
