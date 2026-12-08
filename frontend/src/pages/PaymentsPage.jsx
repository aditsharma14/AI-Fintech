// Payments list with status/gateway/date filters and cursor-based "load more".
import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { apiList } from '../api/client.js';
import { formatPaise } from '../lib/money.js';
import { Badge, ErrorText, Page, inputClass } from '../components/ui.jsx';

const STATUSES = [
  'created',
  'pending',
  'captured',
  'failed',
  'expired',
  'partially_refunded',
  'refunded',
];
const GATEWAYS = ['swiftpay', 'flakypay', 'upislow'];

/** Builds the query string; empty filters are omitted because the API rejects unknown or empty params. */
/** @param {Record<string, string>} filters @param {string | null} cursor */
export function buildQuery(filters, cursor) {
  const params = new URLSearchParams({ limit: '20' });
  for (const [k, v] of Object.entries(filters)) {
    if (!v) continue;
    // A date input gives a local day; the API wants an instant, so the whole day is covered.
    params.set(k, k === 'to' ? `${v}T23:59:59.999Z` : k === 'from' ? `${v}T00:00:00.000Z` : v);
  }
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

export function PaymentsPage() {
  const [filters, setFilters] = useState({ status: '', gateway: '', from: '', to: '' });
  const query = useInfiniteQuery({
    queryKey: ['payments', filters],
    queryFn: ({ pageParam }) => apiList(`/payments?${buildQuery(filters, pageParam)}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  const set = (key) => (e) => setFilters((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Page title="Payments">
      <div className="mb-4 flex flex-wrap gap-3">
        <label className="text-sm">
          Status{' '}
          <select
            aria-label="Status"
            className={inputClass}
            value={filters.status}
            onChange={set('status')}
          >
            <option value="">All</option>
            {STATUSES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Gateway{' '}
          <select
            aria-label="Gateway"
            className={inputClass}
            value={filters.gateway}
            onChange={set('gateway')}
          >
            <option value="">All</option>
            {GATEWAYS.map((g) => (
              <option key={g}>{g}</option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          From{' '}
          <input
            aria-label="From"
            type="date"
            className={inputClass}
            value={filters.from}
            onChange={set('from')}
          />
        </label>
        <label className="text-sm">
          To{' '}
          <input
            aria-label="To"
            type="date"
            className={inputClass}
            value={filters.to}
            onChange={set('to')}
          />
        </label>
      </div>
      <ErrorText error={query.error} />
      {query.isPending ? (
        <p>Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-slate-600">No payments found.</p>
      ) : (
        <table className="w-full rounded bg-white text-left text-sm shadow">
          <thead className="border-b text-slate-600">
            <tr>
              <th className="p-2">Payment</th>
              <th>Gateway</th>
              <th>Amount</th>
              <th>Status</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id} className="border-b last:border-0">
                <td className="p-2">
                  <Link className="underline" to={`/payments/${p.id}`}>
                    {p.id.slice(-8)}
                  </Link>
                </td>
                <td>{p.gateway}</td>
                <td>{formatPaise(p.amount)}</td>
                <td>
                  <Badge value={p.status} />
                </td>
                <td>{new Date(p.createdAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {query.hasNextPage && (
        <button
          className="mt-3 rounded border px-3 py-1.5 text-sm"
          onClick={() => query.fetchNextPage()}
          disabled={query.isFetchingNextPage}
        >
          Load more
        </button>
      )}
    </Page>
  );
}
