// Reconciliation page: open exceptions from the three-way match (settlement file vs ledger vs bank) and a resolve action.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, mutate } from '../api/client.js';
import { formatPaise } from '../lib/money.js';
import {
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
  chargeback_unbooked: 'Chargeback taken by the gateway, not booked in our ledger',
};

const money = (/** @type {number | null} */ v) => (v === null ? '-' : formatPaise(v));

export function ReconciliationPage() {
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['recon-exceptions'],
    queryFn: () => api('/reconciliation/exceptions?status=open'),
  });
  const resolve = useMutation({
    mutationFn: (/** @type {string} */ id) =>
      mutate(`/reconciliation/exceptions/${id}/resolve`, { note: 'resolved from dashboard' }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['recon-exceptions'] }),
  });
  return (
    <Page title="Reconciliation">
      <ErrorText error={resolve.error} />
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
                  onClick={() => resolve.mutate(e.id)}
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
