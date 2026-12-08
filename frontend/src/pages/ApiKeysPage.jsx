// API keys: create (secret shown once), list and revoke. Only owners can manage keys.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, mutate } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Badge, ErrorText, Page, buttonClass, inputClass } from '../components/ui.jsx';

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
          className="mb-4 flex gap-2"
        >
          <input
            aria-label="Key name"
            className={inputClass}
            placeholder="Key name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button className={buttonClass}>Create key</button>
        </form>
      )}
      {secret && (
        <p className="mb-4 break-all rounded bg-amber-50 p-3 text-sm">
          Copy now, it is shown once: <code>{secret}</code>
        </p>
      )}
      <ErrorText error={keys.error ?? create.error ?? revoke.error} />
      <ul className="space-y-2 text-sm">
        {keys.data?.map((k) => (
          <li key={k.id} className="flex items-center gap-3 rounded bg-white p-3 shadow">
            <span className="font-medium">{k.name}</span>
            <code>{k.prefix}…</code>
            {k.revoked && <Badge value="dead" />}
            {isOwner && !k.revoked && (
              <button className="underline" onClick={() => revoke.mutate(k.id)}>
                Revoke
              </button>
            )}
          </li>
        ))}
      </ul>
    </Page>
  );
}
