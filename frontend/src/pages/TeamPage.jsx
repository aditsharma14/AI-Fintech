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

/** The two form fields and the invite call, with one Idempotency-Key per distinct body. @param {(link: string) => void} onInvited */
function useInvite(onInvited) {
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
  return { email, setEmail, role, setRole, sub, invite };
}

/** What the invitee may be: never an owner. @param {{ value: string, onChange: (role: string) => void }} props */
function InviteRole({ value, onChange }) {
  return (
    <Field label="Role">
      {(p) => (
        <select
          {...p}
          className={inputClass}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="developer">Developer</option>
          <option value="viewer">Viewer</option>
        </select>
      )}
    </Field>
  );
}

/** @param {{ onInvited: (link: string) => void }} props */
function InviteForm({ onInvited }) {
  const { email, setEmail, role, setRole, sub, invite } = useInvite(onInvited);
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
      <InviteRole value={role} onChange={setRole} />
      <button className={buttonClass} disabled={invite.isPending}>
        Send invitation
      </button>
      <ErrorText error={invite.error} />
    </form>
  );
}

/** A member's role, changed in place. @param {{ member: any, onRole: (id: string, role: string) => void }} props */
function MemberRole({ member, onRole }) {
  return (
    <select
      aria-label={`Role for ${member.email}`}
      className={inputClass}
      value={member.role}
      onChange={(e) => onRole(member.id, e.target.value)}
    >
      <option value="owner">Owner</option>
      <option value="developer">Developer</option>
      <option value="viewer">Viewer</option>
    </select>
  );
}

/** @param {{ members: any[], me: string | undefined, onRemove: (m: any) => void, onRole: (id: string, role: string) => void }} props */
function MembersTable({ members, me, onRemove, onRole }) {
  return (
    <ResponsiveTable
      caption="Members"
      rows={members}
      rowKey={(m) => m.id}
      columns={[
        { key: 'email', header: 'Email' },
        { key: 'role', header: 'Role', render: (m) => <MemberRole member={m} onRole={onRole} /> },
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
  );
}

/** @param {{ invites: any[], onRevoke: (id: string) => void }} props */
function InvitesTable({ invites, onRevoke }) {
  if (invites.length === 0)
    return <EmptyState title="No pending invitations." hint="Invite someone above." />;
  return (
    <ResponsiveTable
      caption="Pending invitations"
      rows={invites}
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
      <MembersTable members={team.members} me={me} onRemove={onRemove} onRole={onRole} />
      <h2 className="mb-2 mt-6 font-medium">Pending invitations</h2>
      <InvitesTable invites={team.invites} onRevoke={onRevoke} />
    </>
  );
}

/** The one-time invitation link. @param {{ link: string | null, onClose: () => void }} props */
function LinkDialog({ link, onClose }) {
  return (
    <Dialog open={link !== null} title="Send this link" onClose={onClose} dismissible={false}>
      <p className="mb-2 text-sm">
        This is the only time the link is shown. It works once and expires in 7 days.
      </p>
      <p className="mb-4 break-all rounded bg-warn-bg p-3 text-sm">
        <code>{link}</code>
      </p>
      <button className={buttonClass} onClick={onClose}>
        I have copied it
      </button>
    </Dialog>
  );
}

/** Asks before a member is removed. @param {{ member: any, onRemove: (id: string) => void, onClose: () => void, error: any }} props */
function RemoveDialog({ member, onRemove, onClose, error }) {
  return (
    <Dialog open={member !== null} title={`Remove ${member?.email ?? ''}?`} onClose={onClose}>
      <p className="mb-4 text-sm">
        Their account is deleted and every session of theirs ends at once.
      </p>
      <div className="flex gap-2">
        <button className={buttonClass} onClick={() => onRemove(member.id)}>
          Remove member
        </button>
        <button className="rounded border border-line px-3 py-1.5 text-sm" onClick={onClose}>
          Cancel
        </button>
      </div>
      <ErrorText error={error} />
    </Dialog>
  );
}

/** The three calls on the team and what each one refreshes. @param {() => void} done after a removal */
function useTeamActions(done) {
  const client = useQueryClient();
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
      done();
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (/** @type {string} */ id) =>
      api(route('/team/invites/{id}', { id }), { method: 'DELETE' }),
    onSuccess: refresh,
  });
  return { role, remove, revoke };
}

function TeamBody() {
  const { user } = useAuth();
  const [link, setLink] = useState(/** @type {string | null} */ (null));
  const [removing, setRemoving] = useState(/** @type {any} */ (null));
  const team = useQuery({ queryKey: ['team'], queryFn: () => api('/team') });
  const { role, remove, revoke } = useTeamActions(() => setRemoving(null));
  if (team.error) return <ErrorState error={team.error} onRetry={() => team.refetch()} />;
  if (team.isPending) return <Loading label="Loading team…" />;
  return (
    <>
      <InviteForm onInvited={setLink} />
      <LinkDialog link={link} onClose={() => setLink(null)} />
      <RemoveDialog
        member={removing}
        onRemove={(id) => remove.mutate(id)}
        onClose={() => setRemoving(null)}
        error={remove.error}
      />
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
