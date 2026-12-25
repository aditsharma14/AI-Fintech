// Orders: list, create (amount in rupees), and one order with the payments made for it.
import { useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { useSubmission } from '../lib/submission.js';
import { apiList, mutate } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { formatPaise, rupeesToPaise } from '../lib/money.js';
import { formatDateTime } from '../lib/format.js';
import {
  Badge,
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  Loading,
  Page,
  ResponsiveTable,
  buttonClass,
  inputClass,
} from '../components/ui.jsx';
import { read } from '../api/routes.js';

function CreateOrder() {
  const client = useQueryClient();
  const [amount, setAmount] = useState('');
  const [receipt, setReceipt] = useState('');
  const paise = rupeesToPaise(amount);
  const sub = useSubmission();
  const create = useMutation({
    mutationFn: () => {
      const body = { amount: paise, ...(receipt.trim() ? { receipt: receipt.trim() } : {}) };
      return mutate('/orders', body, { key: sub.keyFor(body) });
    },
    onSettled: (_d, err) => sub.finish(!err),
    onSuccess: () => {
      setAmount('');
      setReceipt('');
      client.invalidateQueries({ queryKey: ['orders'] });
    },
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (paise && sub.start()) create.mutate();
      }}
      className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-end"
    >
      <Field label="Order amount (₹)">
        {(p) => (
          <input
            {...p}
            inputMode="decimal"
            className={inputClass}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        )}
      </Field>
      <Field label="Receipt (optional)">
        {(p) => (
          <input
            {...p}
            className={inputClass}
            value={receipt}
            onChange={(e) => setReceipt(e.target.value)}
          />
        )}
      </Field>
      <button className={buttonClass} disabled={create.isPending || !paise}>
        Create order
      </button>
      <ErrorText error={create.error} />
    </form>
  );
}

export function OrdersPage() {
  const { canWrite } = useAuth();
  const list = useInfiniteQuery({
    queryKey: ['orders'],
    queryFn: ({ pageParam }) =>
      apiList(`/orders?limit=20${pageParam ? `&cursor=${pageParam}` : ''}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const rows = list.data?.pages.flatMap((/** @type {any} */ p) => p.items) ?? [];
  return (
    <Page title="Orders">
      {canWrite && <CreateOrder />}
      {list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.isPending ? (
        <Loading label="Loading orders…" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No orders yet."
          hint="Create an order, then pay it from Test checkout."
        />
      ) : (
        <>
          <ResponsiveTable
            caption="Orders"
            rows={rows}
            rowKey={(o) => o.id}
            columns={[
              {
                key: 'id',
                header: 'Order',
                render: (o) => (
                  <Link
                    className="inline-flex min-h-6 min-w-6 items-center font-mono text-xs text-info underline"
                    to={`/orders/${o.id}`}
                  >
                    {o.id.slice(-8)}
                  </Link>
                ),
              },
              { key: 'amount', header: 'Amount', render: (o) => formatPaise(o.amount) },
              { key: 'status', header: 'Status', render: (o) => <Badge value={o.status} /> },
              { key: 'receipt', header: 'Receipt', render: (o) => o.receipt ?? '-' },
              { key: 'at', header: 'Created', render: (o) => formatDateTime(o.createdAt) },
            ]}
          />
          {list.hasNextPage && (
            <button
              className="mt-3 rounded border px-3 py-1.5 text-sm"
              onClick={() => list.fetchNextPage()}
            >
              Load more
            </button>
          )}
        </>
      )}
    </Page>
  );
}

export function OrderDetailPage() {
  const { id } = useParams();
  const order = useQuery({
    queryKey: ['order', id],
    queryFn: () => read('GET /orders/{id}', { id }),
  });
  const payments = useQuery({
    queryKey: ['order-payments', id],
    queryFn: () => apiList(`/payments?orderId=${id}&limit=20`),
  });
  if (order.error) return <ErrorState error={order.error} onRetry={() => order.refetch()} />;
  if (order.isPending) return <Loading label="Loading order…" />;
  const o = order.data;
  return (
    <Page title={`Order ${o.id.slice(-8)}`} actions={<Badge value={o.status} />}>
      <dl className="mb-4 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-muted">Amount</dt>
          <dd>{formatPaise(o.amount)}</dd>
        </div>
        <div>
          <dt className="text-muted">Receipt</dt>
          <dd>{o.receipt ?? '-'}</dd>
        </div>
        <div>
          <dt className="text-muted">Created</dt>
          <dd>{formatDateTime(o.createdAt)}</dd>
        </div>
      </dl>
      <h2 className="mb-2 font-medium">Payments for this order</h2>
      {payments.error ? (
        <ErrorState error={payments.error} onRetry={() => payments.refetch()} />
      ) : payments.isPending ? (
        <Loading label="Loading payments…" />
      ) : payments.data.items.length === 0 ? (
        <EmptyState title="No payments yet." hint="Pay this order from Test checkout." />
      ) : (
        <ResponsiveTable
          caption="Payments for this order"
          rows={payments.data.items}
          rowKey={(p) => p.id}
          columns={[
            {
              key: 'id',
              header: 'Payment',
              render: (p) => (
                <Link className="font-mono text-xs text-info underline" to={`/payments/${p.id}`}>
                  {p.id.slice(-8)}
                </Link>
              ),
            },
            { key: 'status', header: 'Status', render: (p) => <Badge value={p.status} /> },
            { key: 'amount', header: 'Amount', render: (p) => formatPaise(p.amount) },
          ]}
        />
      )}
    </Page>
  );
}
