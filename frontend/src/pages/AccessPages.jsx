// Pages reached by a link or from the account menu: accept an invitation, forgot and reset password, change password.
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { ErrorText, Field, Loading, Page, buttonClass, inputClass } from '../components/ui.jsx';

const post = (/** @type {string} */ path, /** @type {object} */ body) =>
  api(path, { method: 'POST', body: JSON.stringify(body) });

/** @param {{ title: string, children: import('react').ReactNode }} props */
const Card = ({ title, children }) => (
  <main className="mx-auto mt-8 max-w-sm rounded bg-surface p-6 shadow sm:mt-24">
    <h1 className="mb-4 text-xl font-semibold">{title}</h1>
    {children}
  </main>
);

/** @param {{ label: string, value: string, onChange: (v: string) => void, autoComplete?: string, type?: string }} props */
const Text = ({ label, value, onChange, autoComplete = 'off', type = 'text' }) => (
  <Field label={label}>
    {(p) => (
      <input
        {...p}
        type={type}
        autoComplete={autoComplete}
        className={`${inputClass} w-full`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    )}
  </Field>
);

const tooShort = (/** @type {string} */ p) => p.length < 8 || p.length > 72;

/** The invitee chooses a password. @param {{ password: string, setPassword: (v: string) => void, accept: any }} props */
function AcceptForm({ password, setPassword, accept }) {
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!tooShort(password)) accept.mutate();
      }}
    >
      <Text
        label="Choose a password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={setPassword}
      />
      <p className="text-sm text-muted">At least 8 characters.</p>
      <button className={`${buttonClass} w-full`} disabled={accept.isPending || tooShort(password)}>
        Accept invitation
      </button>
      <ErrorText error={accept.error} />
    </form>
  );
}

export function AcceptInvitePage() {
  const token = useSearchParams()[0].get('token') ?? '';
  const { adopt } = useAuth();
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const look = useQuery({
    queryKey: ['invite', token],
    queryFn: () => post('/auth/invites/lookup', { token }),
    enabled: token.length > 0,
  });
  const accept = useMutation({
    mutationFn: () => post('/auth/invites/accept', { token, password }),
    onSuccess: (data) => {
      adopt(data);
      navigate('/payments');
    },
  });
  if (!token || look.error)
    return (
      <Card title="Invitation">
        <p role="alert" className="text-sm">
          This invitation is not valid or has expired. Ask the owner to send a new one.
        </p>
      </Card>
    );
  if (look.isPending) return <Loading label="Checking invitation…" />;
  return (
    <Card title="Join your team">
      <p className="mb-3 text-sm">
        {look.data.businessName} invited <strong>{look.data.email}</strong> as {look.data.role}.
      </p>
      <AcceptForm password={password} setPassword={setPassword} accept={accept} />
    </Card>
  );
}

/** What the page says once the request went through. @param {{ demoMail: any }} props */
function ResetRequested({ demoMail }) {
  return (
    <div role="status" className="space-y-2 text-sm">
      <p>
        If that address has an account, a reset link is on its way. It works once and expires in 30
        minutes.
      </p>
      {demoMail && (
        <p className="break-all rounded bg-warn-bg p-2">
          Demo only, no mail is sent:{' '}
          <Link className="underline" to={demoMail.path}>
            {demoMail.link}
          </Link>
        </p>
      )}
      <Link className="underline" to="/login">
        Back to sign in
      </Link>
    </div>
  );
}

/** @param {{ email: string, setEmail: (v: string) => void, ask: any }} props */
function ForgotForm({ email, setEmail, ask }) {
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (email.trim()) ask.mutate();
      }}
    >
      <Text label="Email" type="email" autoComplete="email" value={email} onChange={setEmail} />
      <button className={`${buttonClass} w-full`} disabled={ask.isPending}>
        Send reset link
      </button>
      <ErrorText error={ask.error} />
      <p className="text-sm">
        <Link className="underline" to="/login">
          Back to sign in
        </Link>
      </p>
    </form>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const ask = useMutation({
    mutationFn: () => post('/auth/password/forgot', { email: email.trim() }),
  });
  // The demo has no mailbox, so it shows the link the mail would carry. A real build never does.
  const demoMail =
    import.meta.env.VITE_DEMO === 'true'
      ? /** @type {any} */ (globalThis).__demoMailbox?.at(-1)
      : null;
  return (
    <Card title="Forgot password">
      {ask.isSuccess ? (
        <ResetRequested demoMail={demoMail} />
      ) : (
        <ForgotForm email={email} setEmail={setEmail} ask={ask} />
      )}
    </Card>
  );
}

/** @param {{ password: string, setPassword: (v: string) => void, reset: any }} props */
function ResetForm({ password, setPassword, reset }) {
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!tooShort(password)) reset.mutate();
      }}
    >
      <Text
        label="New password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={setPassword}
      />
      <p className="text-sm text-muted">At least 8 characters.</p>
      <button className={`${buttonClass} w-full`} disabled={reset.isPending || tooShort(password)}>
        Set new password
      </button>
      <ErrorText error={reset.error} />
    </form>
  );
}

export function ResetPasswordPage() {
  const token = useSearchParams()[0].get('token') ?? '';
  const [password, setPassword] = useState('');
  const reset = useMutation({
    mutationFn: () => post('/auth/password/reset', { token, password }),
  });
  if (!token)
    return (
      <Card title="Reset password">
        <p role="alert" className="text-sm">
          This link is not valid. Ask for a new one.
        </p>
        <Link className="underline" to="/forgot-password">
          Forgot password
        </Link>
      </Card>
    );
  return (
    <Card title="Reset password">
      {reset.isSuccess ? (
        <p role="status" className="text-sm">
          Password changed. Every session was signed out.{' '}
          <Link className="underline" to="/login">
            Sign in
          </Link>
        </p>
      ) : (
        <ResetForm password={password} setPassword={setPassword} reset={reset} />
      )}
    </Card>
  );
}

/**
 * The two password fields of the change form.
 * @param {{ values: { current: string, next: string }, set: { current: (v: string) => void, next: (v: string) => void } }} props
 */
function PasswordPair({ values, set }) {
  return (
    <>
      <Text
        label="Current password"
        type="password"
        autoComplete="current-password"
        value={values.current}
        onChange={set.current}
      />
      <Text
        label="New password"
        type="password"
        autoComplete="new-password"
        value={values.next}
        onChange={set.next}
      />
    </>
  );
}

export function AccountPage() {
  const { user, adopt } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const change = useMutation({
    mutationFn: () =>
      post('/auth/password/change', { currentPassword: current, newPassword: next }),
    onSuccess: (data) => {
      adopt(data);
      setCurrent('');
      setNext('');
    },
  });
  return (
    <Page title="Account">
      <p className="mb-4 text-sm">
        Signed in as <strong>{user?.email}</strong> ({user?.role}).
      </p>
      <h2 className="mb-2 font-medium">Change password</h2>
      <form
        className="max-w-sm space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (current && !tooShort(next)) change.mutate();
        }}
      >
        <PasswordPair values={{ current, next }} set={{ current: setCurrent, next: setNext }} />
        <button className={buttonClass} disabled={change.isPending || !current || tooShort(next)}>
          Change password
        </button>
        <ErrorText error={change.error} />
        {change.isSuccess && (
          <p role="status" className="text-sm">
            Password changed. Your other sessions were signed out.
          </p>
        )}
      </form>
    </Page>
  );
}
