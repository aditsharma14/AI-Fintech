// Webhook deliveries: endpoint settings, delivery list with status filter, attempt log and redelivery of dead events.
import { useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, apiList, mutate } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import {
  Badge,
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  Loading,
  Page,
  buttonClass,
  inputClass,
} from '../components/ui.jsx';
import { read, route } from '../api/routes.js';

function EndpointForm() {
  const { canWrite } = useAuth();
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState(null);
  const current = useQuery({
    queryKey: ['endpoint'],
    queryFn: () => api('/webhook-endpoint').catch(() => null),
  });
  const save = useMutation({
    mutationFn: () => mutate('/webhook-endpoint', { url }, { method: 'PUT' }),
    onSuccess: (d) => {
      setSecret(d.secret);
      queryClient.invalidateQueries({ queryKey: ['endpoint'] });
    },
  });
  return (
    <div className="mb-6 rounded bg-surface p-4 shadow">
      <p className="mb-2 text-sm">Endpoint: {current.data?.url ?? 'not configured'}</p>
      {canWrite && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
        >
          <div className="flex-1">
            <Field label="Endpoint URL" hint="Must be a public https address">
              {(p) => (
                <input
                  {...p}
                  className={`${inputClass} w-full`}
                  placeholder="https://shop.example/hooks"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              )}
            </Field>
          </div>
          <button className={buttonClass}>Save</button>
        </form>
      )}
      <ErrorText error={save.error} />
      {secret && (
        <p className="mt-2 break-all text-sm">
          Signing secret (shown once): <code>{secret}</code>
        </p>
      )}
    </div>
  );
}

/** @param {{ id: string }} props */
function Attempts({ id }) {
  const { data } = useQuery({
    queryKey: ['delivery', id],
    queryFn: () => read('GET /webhook-deliveries/{id}', { id }),
  });
  if (!data) return null;
  return (
    <ul className="mt-1 text-xs text-muted">
      {data.attemptLog.map((/** @type {Record<string, any>} */ a) => (
        <li key={a.attempt}>
          #{a.attempt} {a.ok ? 'ok' : 'failed'} {a.statusCode ?? a.error}
        </li>
      ))}
    </ul>
  );
}

export function DeliveriesPage() {
  const { canWrite } = useAuth();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(null);
  const list = useInfiniteQuery({
    queryKey: ['deliveries', status],
    queryFn: ({ pageParam }) =>
      apiList(
        `/webhook-deliveries?limit=20${status ? `&status=${status}` : ''}${pageParam ? `&cursor=${pageParam}` : ''}`,
      ),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const redeliver = useMutation({
    mutationFn: (/** @type {string} */ id) =>
      mutate(route('/webhook-deliveries/{id}/redeliver', { id })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['deliveries'] }),
  });
  return (
    <Page title="Webhook deliveries">
      <EndpointForm />
      <div className="mb-3">
        <Field label="Delivery status">
          {(p) => (
            <select
              {...p}
              className={inputClass}
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">All</option>
              {['pending', 'delivered', 'dead', 'skipped'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <ErrorText error={redeliver.error} />
      {list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.isPending ? (
        <Loading label="Loading deliveries…" />
      ) : list.data.pages.every((p) => p.items.length === 0) ? (
        <EmptyState
          title="No deliveries yet."
          hint="Events appear here when a payment changes state."
        />
      ) : null}
      <ul className="space-y-2 text-sm">
        {list.data?.pages
          .flatMap((p) => p.items)
          .map((d) => (
            <li key={d.id} className="rounded bg-surface p-3 shadow">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-medium">{d.type}</span>
                <Badge value={d.status} />
                <span className="text-muted">attempts {d.attempts}</span>
                <button
                  className="min-h-6 min-w-6 px-1 underline"
                  aria-expanded={open === d.id}
                  onClick={() => setOpen(open === d.id ? null : d.id)}
                >
                  attempts
                </button>
                {canWrite && d.status === 'dead' && (
                  <button
                    className="min-h-6 min-w-6 px-1 underline"
                    onClick={() => redeliver.mutate(d.id)}
                  >
                    Redeliver
                  </button>
                )}
              </div>
              {d.lastError && <p className="text-xs text-danger">{d.lastError}</p>}
              {open === d.id && <Attempts id={d.id} />}
            </li>
          ))}
      </ul>
      {list.hasNextPage && (
        <button
          className="mt-3 rounded border px-3 py-1.5 text-sm"
          onClick={() => list.fetchNextPage()}
        >
          Load more
        </button>
      )}
    </Page>
  );
}
