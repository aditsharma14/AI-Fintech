// Ledger page: trial balance (derived from journal lines) and recent entries.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api, apiList } from '../api/client.js';
import { formatPaise } from '../lib/money.js';
import { formatDateTime } from '../lib/format.js';
import { EmptyState, ErrorState, Loading, Page, ResponsiveTable } from '../components/ui.jsx';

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
      {balances.error || entries.error ? (
        <ErrorState
          error={balances.error ?? entries.error}
          onRetry={() => {
            balances.refetch();
            entries.refetch();
          }}
        />
      ) : balances.isPending || entries.isPending ? (
        <Loading label="Loading ledger…" />
      ) : null}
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
      <h2 className="mb-2 font-medium">Entries</h2>
      {entries.data && entries.data.pages.every((p) => p.items.length === 0) && (
        <EmptyState
          title="No ledger entries yet."
          hint="Entries appear when a payment is captured."
        />
      )}
      <ul className="space-y-1 text-sm">
        {entries.data?.pages
          .flatMap((p) => p.items)
          .map((e) => (
            <li key={e._id} className="rounded bg-white p-2 shadow">
              <span className="text-slate-500">
                {formatDateTime(e.createdAt)} · payment {String(e.reference).slice(-8)}
                {e.reversalOf ? ' · reversal' : ''}
              </span>
              <div>
                {e.lines.map((l, i) => (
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
    </Page>
  );
}
