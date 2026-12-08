// Ledger page: trial balance (derived from journal lines) and recent entries.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api, apiList } from '../api/client.js';
import { formatPaise } from '../lib/money.js';
import { ErrorText, Page } from '../components/ui.jsx';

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
      <ErrorText error={balances.error ?? entries.error} />
      {b && (
        <table className="mb-8 w-full rounded bg-white text-sm shadow">
          <thead className="border-b text-left text-slate-600">
            <tr>
              <th className="p-2">Account</th>
              <th>Debit</th>
              <th>Credit</th>
              <th>Balance</th>
            </tr>
          </thead>
          <tbody>
            {b.accounts.map((a) => (
              <tr key={a.account} className="border-b">
                <td className="p-2">{a.account}</td>
                <td>{formatPaise(a.debit)}</td>
                <td>{formatPaise(a.credit)}</td>
                <td>{formatPaise(a.balance)}</td>
              </tr>
            ))}
            <tr className="font-medium">
              <td className="p-2">Trial balance</td>
              <td>{formatPaise(b.totalDebit)}</td>
              <td>{formatPaise(b.totalCredit)}</td>
              <td>{b.balanced ? 'balanced' : 'OUT OF BALANCE'}</td>
            </tr>
          </tbody>
        </table>
      )}
      <h2 className="mb-2 font-medium">Entries</h2>
      <ul className="space-y-1 text-sm">
        {entries.data?.pages
          .flatMap((p) => p.items)
          .map((e) => (
            <li key={e._id} className="rounded bg-white p-2 shadow">
              <span className="text-slate-500">
                {new Date(e.createdAt).toLocaleString()} · payment {String(e.reference).slice(-8)}
                {e.reversalOf ? ' · reversal' : ''}
              </span>
              <div>
                {e.lines.map((l, i) => (
                  <span key={i} className="mr-3">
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
