// API keys: create (secret shown once), list and revoke. Only owners can manage keys.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubmission } from '../lib/submission.js';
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
import { route } from '../api/routes.js';

/** What a key can be limited to; the backend's KEY_SCOPES (a test keeps the two equal). */
export const KEY_SCOPES = [
  'payments:read',
  'payments:create',
  'refunds:create',
  'ledger:read',
  'webhooks:read',
  'webhooks:manage',
  'apikeys:read',
];
const OVERLAPS = /** @type {const} */ ([
  [0, 'Retire the old key now'],
  [3600, 'Keep the old key for 1 hour'],
  [86400, 'Keep the old key for 1 day'],
  [604800, 'Keep the old key for 7 days'],
]);

/**
 * @param
 * {{ target: any, overlap: number, setOverlap: (n: number) => void, rotate: { mutate: () => void, isPending: boolean, error: any },
 *     onClose: () => void }}
 * props
 */
function RotateDialog({ target, overlap, setOverlap, rotate, onClose }) {
  return (
    <Dialog open={target !== null} title={`Rotate ${target?.name ?? ''}`} onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          rotate.mutate();
        }}
      >
        <Field label="Old key">
          {(p) => (
            <select
              {...p}
              className={inputClass}
              value={overlap}
              onChange={(e) => setOverlap(Number(e.target.value))}
            >
              {OVERLAPS.map(([secs, label]) => (
                <option key={secs} value={secs}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <button className={buttonClass} disabled={rotate.isPending}>
          Rotate key
        </button>
        <ErrorText error={rotate.error} />
      </form>
    </Dialog>
  );
}

/** Reloads the key list after any change. */
function useRefreshKeys() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ['api-keys'] });
}

/** The create form's state and call, with one Idempotency-Key per distinct body. @param {(secret: any) => void} onSecret */
function useCreateKey(onSecret) {
  const refresh = useRefreshKeys();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState(/** @type {string[]} */ (['payments:read']));
  const sub = useSubmission();
  const create = useMutation({
    mutationFn: () => {
      const body = { name, scopes };
      return mutate('/api-keys', body, { key: sub.keyFor(body) });
    },
    onSettled: (_d, err) => sub.finish(!err),
    onSuccess: (k) => {
      onSecret(k.secret);
      setName('');
      refresh();
    },
  });
  return { name, setName, scopes, setScopes, sub, create };
}

/** Which key is being rotated, for how long the old one lives on, and the call. @param {(secret: any) => void} onSecret */
function useRotateKey(onSecret) {
  const refresh = useRefreshKeys();
  const [rotating, setRotating] = useState(/** @type {any} */ (null));
  const [overlap, setOverlap] = useState(86400);
  const rotate = useMutation({
    mutationFn: () =>
      mutate(route('/api-keys/{id}/rotate', { id: rotating.id }), { overlapSeconds: overlap }),
    onSuccess: (k) => {
      setRotating(null);
      onSecret(k.secret);
      refresh();
    },
  });
  return { rotating, setRotating, overlap, setOverlap, rotate };
}

function useRevokeKey() {
  const refresh = useRefreshKeys();
  return useMutation({
    mutationFn: (/** @type {string} */ id) =>
      api(route('/api-keys/{id}', { id }), { method: 'DELETE' }),
    onSuccess: refresh,
  });
}

/**
 * One checkbox per scope a key can be limited to.
 * @param {{ scopes: string[], setScopes: (f: (cur: string[]) => string[]) => void }} props
 */
function ScopePicker({ scopes, setScopes }) {
  return (
    <fieldset className="min-w-0 text-sm">
      <legend className="font-medium">Scopes</legend>
      <div className="flex flex-wrap gap-x-3">
        {KEY_SCOPES.map((s) => (
          <label key={s} className="flex min-h-6 items-center gap-1">
            <input
              type="checkbox"
              className="h-6 w-6"
              checked={scopes.includes(s)}
              onChange={(e) =>
                setScopes((cur) => (e.target.checked ? [...cur, s] : cur.filter((x) => x !== s)))
              }
            />
            {s}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** @param {{ form: ReturnType<typeof useCreateKey> }} props */
function CreateKeyForm({ form }) {
  const { name, setName, scopes, setScopes, sub, create } = form;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && sub.start()) create.mutate();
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
      <ScopePicker scopes={scopes} setScopes={setScopes} />
      <button className={buttonClass} disabled={create.isPending || scopes.length === 0}>
        Create key
      </button>
    </form>
  );
}

/** The full key, shown once. @param {{ secret: string | null, onClose: () => void }} props */
function SecretDialog({ secret, onClose }) {
  return (
    <Dialog open={secret !== null} title="Copy your API key" onClose={onClose} dismissible={false}>
      <p className="mb-2 text-sm">This is the only time the full key is shown.</p>
      <p className="mb-4 break-all rounded bg-warn-bg p-3 text-sm">
        <code>{secret}</code>
      </p>
      <button className={buttonClass} onClick={onClose}>
        I have copied it
      </button>
    </Dialog>
  );
}

/** @param {{ k: Record<string, any>, isOwner: boolean, onRotate: (k: any) => void, onRevoke: (id: string) => void }} props */
function KeyRow({ k, isOwner, onRotate, onRevoke }) {
  const canAct = isOwner && !k.revoked;
  return (
    <li className="flex flex-wrap items-center gap-3 rounded bg-surface p-3 shadow">
      <span className="font-medium">{k.name}</span>
      <code>{k.prefix}…</code>
      <span className="text-muted">{(k.scopes ?? []).join(', ')}</span>
      {k.expiresAt && (
        <span className="text-muted">retires {new Date(k.expiresAt).toLocaleString()}</span>
      )}
      {k.revoked && <Badge value="dead" />}
      {canAct && (
        <button
          className="min-h-6 min-w-6 px-1 underline"
          aria-label={`Rotate key ${k.name}`}
          onClick={() => onRotate(k)}
        >
          Rotate
        </button>
      )}
      {canAct && (
        <button
          className="min-h-6 min-w-6 px-1 underline"
          aria-label={`Revoke key ${k.name}`}
          onClick={() => onRevoke(k.id)}
        >
          Revoke
        </button>
      )}
    </li>
  );
}

/** @param {{ keys: any, isOwner: boolean, onRotate: (k: any) => void, onRevoke: (id: string) => void }} props */
function KeyList({ keys, isOwner, onRotate, onRevoke }) {
  if (keys.error) return <ErrorState error={keys.error} onRetry={() => keys.refetch()} />;
  if (keys.isPending) return <Loading label="Loading API keys…" />;
  if (keys.data.length === 0)
    return (
      <EmptyState title="No API keys yet." hint="Create one to call the API from your server." />
    );
  return (
    <ul className="space-y-2 text-sm">
      {keys.data.map((/** @type {Record<string, any>} */ k) => (
        <KeyRow key={k.id} k={k} isOwner={isOwner} onRotate={onRotate} onRevoke={onRevoke} />
      ))}
    </ul>
  );
}

export function ApiKeysPage() {
  const { user } = useAuth();
  const [secret, setSecret] = useState(null);
  const form = useCreateKey(setSecret);
  const { rotating, setRotating, overlap, setOverlap, rotate } = useRotateKey(setSecret);
  const revoke = useRevokeKey();
  const keys = useQuery({ queryKey: ['api-keys'], queryFn: () => api('/api-keys') });
  const isOwner = user?.role === 'owner';
  return (
    <Page title="API keys">
      {isOwner && <CreateKeyForm form={form} />}
      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
      <RotateDialog
        target={rotating}
        overlap={overlap}
        setOverlap={setOverlap}
        rotate={rotate}
        onClose={() => setRotating(null)}
      />
      <ErrorText error={form.create.error ?? revoke.error} />
      <KeyList
        keys={keys}
        isOwner={isOwner}
        onRotate={setRotating}
        onRevoke={(id) => revoke.mutate(id)}
      />
    </Page>
  );
}
