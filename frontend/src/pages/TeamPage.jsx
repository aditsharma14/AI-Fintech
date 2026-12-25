// Team (owner only): invite a developer or viewer, change roles, remove members. Invitation links are shown once.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubmission } from '../lib/submission.js';
import { api, mutate } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { formatDateTime } from '../lib/format.js';
import {
  Dialog,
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
import { route } from '../api/routes.js';

/** The link an invitee opens, on this site, under its base path. @param {string} token */
const inviteLink = (token) =>
  new URL(`${import.meta.env.BASE_URL}accept-invite?token=${token}`, window.location.origin).href;

/** @param {{ onInvited: (link: string) => void }} props */
function InviteForm({ onInvited }) {
  const client = useQueryClient();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('developer');
  const sub = useSubmission();
  const invite = useMutation({
    mutationFn: () => {
      const body = { email: email.trim(), role };
      return mutate('/team/invites', body, { key: sub.keyFor(body) });
    },
    onSettled: (_d, err) => sub.finish(!err),
    onSuccess: (i) => {
      setEmail('');
      client.invalidateQueries({ queryKey: ['team'] });
      onInvited(inviteLink(i.token));
    },
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (email.trim() && sub.start()) invite.mutate();
      }}
      className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-end"
    >
      <Field label="Invite by email">
        {(p) => (
          <input
            {...p}
            type="email"
            autoComplete="off"
            className={inputClass}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        )}
      </Field>
      <Field label="Role">
        {(p) => (
          <select
            {...p}
            className={inputClass}
            value={role}
            onChange={(e) => setRole(e.target.value)}
          >
            <option value="developer">Developer</option>
            <option value="viewer">Viewer</option>
          </select>
        )}
      </Field>
      <button className={buttonClass} disabled={invite.isPending}>
        Send invitation
      </button>
      <ErrorText error={invite.error} />
    </form>
  );
}

/**
 * @param
 * {{ team: { members: any[], invites: any[] }, me: string | undefined, onRemove: (m: any) => void,
 *     onRole: (id: string, role: string) => void, onRevoke: (id: string) => void }}
 * props
 */
function Lists({ team, me, onRemove, onRole, onRevoke }) {
  return (
    <>
      <ResponsiveTable
        caption="Members"
        rows={team.members}
        rowKey={(m) => m.id}
        columns={[
          { key: 'email', header: 'Email' },
          {
            key: 'role',
            header: 'Role',
            render: (m) => (
              <select
                aria-label={`Role for ${m.email}`}
                className={inputClass}
                value={m.role}
                onChange={(e) => onRole(m.id, e.target.value)}
              >
                <option value="owner">Owner</option>
                <option value="developer">Developer</option>
                <option value="viewer">Viewer</option>
              </select>
            ),
          },
          {
            key: 'action',
            header: 'Action',
            render: (m) => (
              <button
                className="min-h-6 min-w-6 px-1 underline"
                aria-label={`${m.id === me ? 'Leave' : 'Remove'} ${m.email}`}
                onClick={() => onRemove(m)}
              >
                {m.id === me ? 'Leave' : 'Remove'}
              </button>
            ),
          },
        ]}
      />
      <h2 className="mb-2 mt-6 font-medium">Pending invitations</h2>
      {team.invites.length === 0 ? (
        <EmptyState title="No pending invitations." hint="Invite someone above." />
      ) : (
        <ResponsiveTable
          caption="Pending invitations"
          rows={team.invites}
          rowKey={(i) => i.id}
          columns={[
            { key: 'email', header: 'Email' },
            { key: 'role', header: 'Role' },
            { key: 'expires', header: 'Expires', render: (i) => formatDateTime(i.expiresAt) },
            {
              key: 'action',
              header: 'Action',
              render: (i) => (
                <button
                  className="min-h-6 min-w-6 px-1 underline"
                  aria-label={`Revoke invitation for ${i.email}`}
                  onClick={() => onRevoke(i.id)}
                >
                  Revoke
                </button>
              ),
            },
          ]}
        />
      )}
    </>
  );
}

function TeamBody() {
  const { user } = useAuth();
  const client = useQueryClient();
  const [link, setLink] = useState(/** @type {string | null} */ (null));
  const [removing, setRemoving] = useState(/** @type {any} */ (null));
  const team = useQuery({ queryKey: ['team'], queryFn: () => api('/team') });
  const refresh = () => client.invalidateQueries({ queryKey: ['team'] });
  const role = useMutation({
    mutationFn: (/** @type {{ id: string, role: string }} */ v) =>
      mutate(route('/team/members/{id}', { id: v.id }), { role: v.role }, { method: 'PATCH' }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (/** @type {string} */ id) =>
      api(route('/team/members/{id}', { id }), { method: 'DELETE' }),
    onSuccess: () => {
      setRemoving(null);
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (/** @type {string} */ id) =>
      api(route('/team/invites/{id}', { id }), { method: 'DELETE' }),
    onSuccess: refresh,
  });
  if (team.error) return <ErrorState error={team.error} onRetry={() => team.refetch()} />;
  if (team.isPending) return <Loading label="Loading team…" />;
  return (
    <>
      <InviteForm onInvited={setLink} />
      <Dialog
        open={link !== null}
        title="Send this link"
        onClose={() => setLink(null)}
        dismissible={false}
      >
        <p className="mb-2 text-sm">
          This is the only time the link is shown. It works once and expires in 7 days.
        </p>
        <p className="mb-4 break-all rounded bg-warn-bg p-3 text-sm">
          <code>{link}</code>
        </p>
        <button className={buttonClass} onClick={() => setLink(null)}>
          I have copied it
        </button>
      </Dialog>
      <Dialog
        open={removing !== null}
        title={`Remove ${removing?.email ?? ''}?`}
        onClose={() => setRemoving(null)}
      >
        <p className="mb-4 text-sm">
          Their account is deleted and every session of theirs ends at once.
        </p>
        <div className="flex gap-2">
          <button className={buttonClass} onClick={() => remove.mutate(removing.id)}>
            Remove member
          </button>
          <button
            className="rounded border border-line px-3 py-1.5 text-sm"
            onClick={() => setRemoving(null)}
          >
            Cancel
          </button>
        </div>
        <ErrorText error={remove.error} />
      </Dialog>
      <ErrorText error={role.error ?? revoke.error} />
      <Lists
        team={team.data}
        me={user?.id}
        onRemove={setRemoving}
        onRole={(id, r) => role.mutate({ id, role: r })}
        onRevoke={(id) => revoke.mutate(id)}
      />
    </>
  );
}

export function TeamPage() {
  const { user } = useAuth();
  return (
    <Page title="Team">
      {user?.role === 'owner' ? (
        <TeamBody />
      ) : (
        <EmptyState
          title="Only owners manage the team."
          hint="Ask an owner to invite or change someone."
        />
      )}
    </Page>
  );
}
