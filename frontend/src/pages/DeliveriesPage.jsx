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

/** The saved endpoint, the URL being typed, and the save call (it returns the signing secret once). */
function useEndpoint() {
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
  return { url, setUrl, secret, current, save };
}

/** @param {{ url: string, setUrl: (v: string) => void, onSave: () => void }} props */
function EndpointUrlForm({ url, setUrl, onSave }) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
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
  );
}

function EndpointForm() {
  const { canWrite } = useAuth();
  const { url, setUrl, secret, current, save } = useEndpoint();
  return (
    <div className="mb-6 rounded bg-surface p-4 shadow">
      <p className="mb-2 text-sm">Endpoint: {current.data?.url ?? 'not configured'}</p>
      {canWrite && <EndpointUrlForm url={url} setUrl={setUrl} onSave={() => save.mutate()} />}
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

/** @param {{ value: string, onChange: (v: string) => void }} props */
function StatusFilter({ value, onChange }) {
  return (
    <div className="mb-3">
      <Field label="Delivery status">
        {(p) => (
          <select
            {...p}
            className={inputClass}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          >
            <option value="">All</option>
            {['pending', 'delivered', 'dead', 'skipped'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        )}
      </Field>
    </div>
  );
}

/** @param {{ d: any, open: boolean, onToggle: () => void, onRedeliver: (() => void) | null }} props */
function DeliveryRow({ d, open, onToggle, onRedeliver }) {
  return (
    <li className="rounded bg-surface p-3 shadow">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-medium">{d.type}</span>
        <Badge value={d.status} />
        <span className="text-muted">attempts {d.attempts}</span>
        <button className="min-h-6 min-w-6 px-1 underline" aria-expanded={open} onClick={onToggle}>
          attempts
        </button>
        {onRedeliver && (
          <button className="min-h-6 min-w-6 px-1 underline" onClick={onRedeliver}>
            Redeliver
          </button>
        )}
      </div>
      {d.lastError && <p className="text-xs text-danger">{d.lastError}</p>}
      {open && <Attempts id={d.id} />}
    </li>
  );
}

/** The delivery pages for one status filter, and the redeliver call. @param {string} status */
function useDeliveries(status) {
  const queryClient = useQueryClient();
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
  return { list, redeliver };
}

/** What stands in for the list while it loads, fails or is empty; nothing once there are rows. @param {{ list: any }} props */
function ListState({ list }) {
  if (list.error) return <ErrorState error={list.error} onRetry={() => list.refetch()} />;
  if (list.isPending) return <Loading label="Loading deliveries…" />;
  if (list.data.pages.every((/** @type {any} */ p) => p.items.length === 0))
    return (
      <EmptyState
        title="No deliveries yet."
        hint="Events appear here when a payment changes state."
      />
    );
  return null;
}

export function DeliveriesPage() {
  const { canWrite } = useAuth();
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(null);
  const { list, redeliver } = useDeliveries(status);
  return (
    <Page title="Webhook deliveries">
      <EndpointForm />
      <StatusFilter value={status} onChange={setStatus} />
      <ErrorText error={redeliver.error} />
      <ListState list={list} />
      <ul className="space-y-2 text-sm">
        {list.data?.pages
          .flatMap((p) => p.items)
          .map((d) => (
            <DeliveryRow
              key={d.id}
              d={d}
              open={open === d.id}
              onToggle={() => setOpen(open === d.id ? null : d.id)}
              onRedeliver={canWrite && d.status === 'dead' ? () => redeliver.mutate(d.id) : null}
            />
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
