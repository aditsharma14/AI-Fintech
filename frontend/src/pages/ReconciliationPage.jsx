// Reconciliation page: open exceptions from the three-way match (settlement file vs ledger vs bank) and a resolve action.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../auth/AuthContext.jsx';
import { api } from '../api/client.js';
import { EmptyState, ErrorState, Loading, Page, ResponsiveTable } from '../components/ui.jsx';
import { ResolveDialog } from './reconciliation/ResolveDialog.jsx';
import { PaymentLink, labelOf, money } from './reconciliation/review.jsx';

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

/**
 * The table's columns; the action column only for a person who can write.
 * @param {boolean} canWrite @param {(e: any) => void} pick
 */
const columnsFor = (/** @type {boolean} */ canWrite, /** @type {(e: any) => void} */ pick) => [
  { key: 'date', header: 'Date' },
  { key: 'gateway', header: 'Gateway' },
  {
    key: 'reason',
    header: 'Reason',
    render: (/** @type {any} */ e) =>
      REASONS[/** @type {keyof typeof REASONS} */ (e.reason)] ?? e.reason,
  },
  {
    key: 'reference',
    header: 'Reference',
    render: (/** @type {any} */ e) => (
      <span id={`ref-${e.id}`} className="text-xs" title={e.reference}>
        <span className="font-mono">{labelOf(e)}</span> <PaymentLink e={e} />
      </span>
    ),
  },
  {
    key: 'expected',
    header: 'Expected',
    render: (/** @type {any} */ e) => money(e.expected, e.expectedCurrency),
  },
  {
    key: 'actual',
    header: 'Actual',
    render: (/** @type {any} */ e) => money(e.actual, e.actualCurrency),
  },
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
              onClick={() => pick(e)}
            >
              Resolve
            </button>
          ),
        },
      ]),
];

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
        target={list.data?.find((/** @type {any} */ e) => e.id === target?.id) ?? target}
        onClose={() => setTarget(null)}
        onStale={() => client.invalidateQueries({ queryKey: ['recon-exceptions'] })}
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
          rowKey={(/** @type {any} */ e) => e.id}
          columns={columnsFor(canWrite, setTarget)}
        />
      )}
    </Page>
  );
}
