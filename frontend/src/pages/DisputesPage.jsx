// Disputes (read-only): the list with what each one holds, and one dispute with its payment's amounts. Opened and closed by the gateway
// only.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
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
} from '../components/ui.jsx';
import { read } from '../api/routes.js';

const MEANING = {
  opened: 'Open: the amount is held out of your balance until the gateway decides.',
  won: 'Won: the held amount went back to your balance.',
  lost: 'Lost: the amount went to the cardholder.',
};

/** @param {{ list: any, rows: any[], held: number }} props */
function DisputeTable({ list, rows, held }) {
  return (
    <>
      <p className="mb-3 text-sm">
        Held by open disputes: <strong>{formatPaise(held)}</strong>
      </p>
      <ResponsiveTable
        caption="Disputes"
        rows={rows}
        rowKey={(d) => d.id}
        columns={[
          {
            key: 'id',
            header: 'Dispute',
            render: (d) => (
              <Link className="font-mono text-xs text-info underline" to={`/disputes/${d.id}`}>
                {d.gatewayDisputeId}
              </Link>
            ),
          },
          { key: 'status', header: 'Status', render: (d) => <Badge value={d.status} /> },
          { key: 'amount', header: 'Amount', render: (d) => formatPaise(d.amount) },
          { key: 'held', header: 'Held now', render: (d) => formatPaise(d.heldAmount) },
          { key: 'at', header: 'Opened', render: (d) => formatDateTime(d.createdAt) },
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
  );
}

export function DisputesPage() {
  const list = useInfiniteQuery({
    queryKey: ['disputes'],
    queryFn: ({ pageParam }) =>
      apiList(`/disputes?limit=20${pageParam ? `&cursor=${pageParam}` : ''}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const rows = list.data?.pages.flatMap((/** @type {any} */ p) => p.items) ?? [];
  const held = list.data?.pages[0]?.meta?.totalHeld ?? 0;
  return (
    <Page title="Disputes">
      {list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.isPending ? (
        <Loading label="Loading disputes…" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No disputes."
          hint="A dispute appears here when a cardholder challenges a payment."
        />
      ) : (
        <DisputeTable list={list} rows={rows} held={held} />
      )}
    </Page>
  );
}

/** One label and value in a grid of facts. @param {{ label: string, children: import('react').ReactNode }} props */
function Fact({ label, children }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** @param {{ d: any }} props */
function DisputeFacts({ d }) {
  return (
    <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
      <Fact label="Disputed">{formatPaise(d.amount)}</Fact>
      <Fact label="Held now">{formatPaise(d.heldAmount)}</Fact>
      <Fact label="Opened">{formatDateTime(d.createdAt)}</Fact>
      <Fact label="Closed">{d.closedAt ? formatDateTime(d.closedAt) : 'Not yet'}</Fact>
    </dl>
  );
}

/** @param {{ p: any }} props */
function DisputedPayment({ p }) {
  return (
    <>
      <h2 className="mb-2 mt-4 font-medium">Payment</h2>
      <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        <Fact label="Payment">
          <Link className="text-info underline" to={`/payments/${p.id}`}>
            {p.id.slice(-8)}
          </Link>
        </Fact>
        <Fact label="Captured">{formatPaise(p.amount)}</Fact>
        <Fact label="Refunded">{formatPaise(p.refundedAmount)}</Fact>
        <Fact label="Still refundable">{formatPaise(p.refundableAmount)}</Fact>
      </dl>
    </>
  );
}

export function DisputeDetailPage() {
  const { id } = useParams();
  const q = useQuery({
    queryKey: ['dispute', id],
    queryFn: () => read('GET /disputes/{id}', { id }),
  });
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  if (q.isPending) return <Loading label="Loading dispute…" />;
  const d = q.data;
  return (
    <Page title={`Dispute ${d.gatewayDisputeId}`} actions={<Badge value={d.status} />}>
      <p className="mb-3 text-sm">{MEANING[/** @type {keyof typeof MEANING} */ (d.status)]}</p>
      {d.overcommitted && (
        <p role="note" className="mb-3 rounded border border-warn p-2 text-sm">
          Opened on money already promised to refunds. Look at this one.
        </p>
      )}
      <DisputeFacts d={d} />
      {d.payment && <DisputedPayment p={d.payment} />}
    </Page>
  );
}
