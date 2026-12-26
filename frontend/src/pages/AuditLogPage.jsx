// Audit log (owner only): who changed what, newest first, with the before and after of each change.
import { useInfiniteQuery } from '@tanstack/react-query';
import { apiList } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { formatDateTime } from '../lib/format.js';
import { EmptyState, ErrorState, Loading, Page, ResponsiveTable } from '../components/ui.jsx';

/** @param {unknown} v */
const show = (v) => (v === null || v === undefined ? '-' : JSON.stringify(v));

/** What the audit table shows about each change. */
const AUDIT_COLUMNS = [
  { key: 'at', header: 'When', render: (/** @type {any} */ e) => formatDateTime(e.createdAt) },
  { key: 'action', header: 'Action' },
  {
    key: 'actor',
    header: 'By',
    render: (/** @type {any} */ e) =>
      `${e.actor?.kind ?? ''} ${String(e.actor?.id ?? '').slice(-6)}`,
  },
  {
    key: 'target',
    header: 'Target',
    render: (/** @type {any} */ e) => `${e.target?.type} ${String(e.target?.id ?? '').slice(-6)}`,
  },
  {
    key: 'before',
    header: 'Before',
    render: (/** @type {any} */ e) => <code className="break-all text-xs">{show(e.before)}</code>,
  },
  {
    key: 'after',
    header: 'After',
    render: (/** @type {any} */ e) => <code className="break-all text-xs">{show(e.after)}</code>,
  },
];

function AuditBody() {
  const list = useInfiniteQuery({
    queryKey: ['audit-log'],
    queryFn: ({ pageParam }) =>
      apiList(`/audit-log?limit=20${pageParam ? `&cursor=${pageParam}` : ''}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const rows = list.data?.pages.flatMap((/** @type {any} */ p) => p.items) ?? [];
  if (list.error) return <ErrorState error={list.error} onRetry={() => list.refetch()} />;
  if (list.isPending) return <Loading label="Loading audit log…" />;
  if (rows.length === 0)
    return (
      <EmptyState
        title="Nothing recorded yet."
        hint="Key, team and other administrative changes appear here."
      />
    );
  return (
    <>
      <ResponsiveTable
        caption="Administrative changes"
        rows={rows}
        rowKey={(e) => e.id}
        columns={AUDIT_COLUMNS}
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

export function AuditLogPage() {
  const { user } = useAuth();
  return (
    <Page title="Audit log">
      {user?.role === 'owner' ? (
        <AuditBody />
      ) : (
        <EmptyState title="Only owners can read the audit log." hint="Ask an owner." />
      )}
    </Page>
  );
}
