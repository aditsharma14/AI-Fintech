// Ledger page: trial balance (derived from journal lines) and recent entries.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api, apiList } from '../api/client.js';
import { formatPaise } from '../lib/money.js';
import { formatDateTime } from '../lib/format.js';
import { EmptyState, ErrorState, Loading, Page, ResponsiveTable } from '../components/ui.jsx';

/** @param {{ balances: any, entries: any }} props */
function LedgerStatus({ balances, entries }) {
  if (balances.error || entries.error)
    return (
      <ErrorState
        error={balances.error ?? entries.error}
        onRetry={() => {
          balances.refetch();
          entries.refetch();
        }}
      />
    );
  return balances.isPending || entries.isPending ? <Loading label="Loading ledger…" /> : null;
}

/** @param {{ entries: any }} props */
function EntryList({ entries }) {
  const rows = entries.data?.pages.flatMap((/** @type {any} */ p) => p.items) ?? [];
  return (
    <>
      <h2 className="mb-2 font-medium">Entries</h2>
      {entries.data && rows.length === 0 && (
        <EmptyState
          title="No ledger entries yet."
          hint="Entries appear when a payment is captured."
        />
      )}
      <ul className="space-y-1 text-sm">
        {rows.map((/** @type {any} */ e) => (
          <li key={e.id} className="rounded bg-surface p-2 shadow">
            <span className="text-muted">
              {formatDateTime(e.createdAt)} · payment {String(e.reference).slice(-8)}
              {e.reversalOf ? ' · reversal' : ''}
            </span>
            <div>
              {e.lines.map((/** @type {any} */ l, /** @type {number} */ i) => (
                <span key={i} className="mr-3 inline-block">
                  {l.side === 'debit' ? 'Dr' : 'Cr'} {l.account} {formatPaise(l.amount)}
                </span>
              ))}
            </div>
          </li>
        ))}
      </ul>
      {entries.hasNextPage && (
        <button
          className="mt-3 rounded border px-3 py-1.5 text-sm"
          onClick={() => entries.fetchNextPage()}
        >
          Load more
        </button>
      )}
    </>
  );
}

export function LedgerPage() {
  const balances = useQuery({
    queryKey: ['ledger-balances'],
    queryFn: () => api('/ledger/balances'),
  });
  const entries = useInfiniteQuery({
    queryKey: ['ledger-entries'],
    queryFn: ({ pageParam }) =>
      apiList(`/ledger/entries?limit=20${pageParam ? `&cursor=${pageParam}` : ''}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const b = balances.data;
  return (
    <Page title="Ledger">
      <LedgerStatus balances={balances} entries={entries} />
      {b && (
        <div className="mb-8">
          <ResponsiveTable
            caption="Account balances"
            rows={[
              ...b.accounts,
              {
                account: 'Trial balance',
                debit: b.totalDebit,
                credit: b.totalCredit,
                balance: null,
                status: b.balanced ? 'balanced' : 'OUT OF BALANCE',
              },
            ]}
            rowKey={(a) => a.account}
            columns={[
              { key: 'account', header: 'Account' },
              { key: 'debit', header: 'Debit', render: (a) => formatPaise(a.debit) },
              { key: 'credit', header: 'Credit', render: (a) => formatPaise(a.credit) },
              {
                key: 'balance',
                header: 'Balance',
                render: (a) => (a.status ? a.status : formatPaise(a.balance)),
              },
            ]}
          />
        </div>
      )}
      <EntryList entries={entries} />
    </Page>
  );
}
