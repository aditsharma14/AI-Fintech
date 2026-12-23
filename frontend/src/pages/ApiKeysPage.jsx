// API keys: create (secret shown once), list and revoke. Only owners can manage keys.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, mutate } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import {
  Badge,
  Dialog,
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  Loading,
  Page,
  buttonClass,
  inputClass,
} from '../components/ui.jsx';

export function ApiKeysPage() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [secret, setSecret] = useState(null);
  const keys = useQuery({ queryKey: ['api-keys'], queryFn: () => api('/api-keys') });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['api-keys'] });
  const create = useMutation({
    mutationFn: () => mutate('/api-keys', { name }),
    onSuccess: (k) => {
      setSecret(k.secret);
      setName('');
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id) => api(`/api-keys/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const isOwner = user?.role === 'owner';
  return (
    <Page title="API keys">
      {isOwner && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
          className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-end"
        >
          <Field label="Key name">
            {(p) => (
              <input
                {...p}
                className={inputClass}
                placeholder="e.g. production server"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
          <button className={buttonClass} disabled={create.isPending}>
            Create key
          </button>
        </form>
      )}
      <Dialog open={secret !== null} title="Copy your API key" onClose={() => setSecret(null)}>
        <p className="mb-2 text-sm">This is the only time the full key is shown.</p>
        <p className="mb-4 break-all rounded bg-warn-bg p-3 text-sm">
          <code>{secret}</code>
        </p>
        <button className={buttonClass} onClick={() => setSecret(null)}>
          I have copied it
        </button>
      </Dialog>
      <ErrorText error={create.error ?? revoke.error} />
      {keys.error ? (
        <ErrorState error={keys.error} onRetry={() => keys.refetch()} />
      ) : keys.isPending ? (
        <Loading label="Loading API keys…" />
      ) : keys.data.length === 0 ? (
        <EmptyState title="No API keys yet." hint="Create one to call the API from your server." />
      ) : (
        <ul className="space-y-2 text-sm">
          {keys.data.map((/** @type {Record<string, any>} */ k) => (
            <li
              key={k.id}
              className="flex flex-wrap items-center gap-3 rounded bg-surface p-3 shadow"
            >
              <span className="font-medium">{k.name}</span>
              <code>{k.prefix}…</code>
              {k.revoked && <Badge value="dead" />}
              {isOwner && !k.revoked && (
                <button
                  className="min-h-6 min-w-6 px-1 underline"
                  aria-label={`Revoke key ${k.name}`}
                  onClick={() => revoke.mutate(k.id)}
                >
                  Revoke
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
