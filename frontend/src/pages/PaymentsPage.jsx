// Payments list with status/gateway/date filters and cursor-based "load more".
import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { apiList } from '../api/client.js';
import { formatPaise } from '../lib/money.js';
import { formatDateTime } from '../lib/format.js';
import {
  Badge,
  EmptyState,
  ErrorState,
  Loading,
  Page,
  ResponsiveTable,
  inputClass,
} from '../components/ui.jsx';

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

/**
 * What an empty list says: about the filters when some are set, otherwise where a first payment comes from.
 * @param {{ filtered: boolean }} props
 */
function NoPayments({ filtered }) {
  if (filtered)
    return (
      <EmptyState
        title="No payments found."
        hint="Try clearing the filters, or create a payment from an order."
      />
    );
  return (
    <EmptyState
      title="No payments yet."
      hint="Make a test payment, or call the API with a key."
      action={
        <span className="flex justify-center gap-4">
          <Link className="underline" to="/checkout">
            Test checkout
          </Link>
          <Link className="underline" to="/api-keys">
            API keys
          </Link>
        </span>
      }
    />
  );
}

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
  const set =
    (/** @type {string} */ key) =>
    (/** @type {import('react').ChangeEvent<HTMLInputElement | HTMLSelectElement>} */ e) =>
      setFilters((f) => ({ ...f, [key]: e.target.value }));

  return (
    <Page title="Payments">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap">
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
            className={`${inputClass} focus-ring`}
            value={filters.from}
            onChange={set('from')}
          />
        </label>
        <label className="text-sm">
          To{' '}
          <input
            aria-label="To"
            type="date"
            className={`${inputClass} focus-ring`}
            value={filters.to}
            onChange={set('to')}
          />
        </label>
      </div>
      {query.error ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : query.isPending ? (
        <Loading label="Loading payments…" />
      ) : rows.length === 0 ? (
        <NoPayments filtered={Object.values(filters).some(Boolean)} />
      ) : (
        <ResponsiveTable
          caption="Payments"
          rows={rows}
          rowKey={(p) => p.id}
          columns={[
            {
              key: 'id',
              header: 'Payment',
              render: (p) => (
                <Link
                  className="inline-flex min-h-6 min-w-6 items-center underline"
                  to={`/payments/${p.id}`}
                >
                  {p.id.slice(-8)}
                </Link>
              ),
            },
            { key: 'gateway', header: 'Gateway' },
            { key: 'amount', header: 'Amount', render: (p) => formatPaise(p.amount) },
            { key: 'status', header: 'Status', render: (p) => <Badge value={p.status} /> },
            { key: 'createdAt', header: 'Created', render: (p) => formatDateTime(p.createdAt) },
          ]}
        />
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
