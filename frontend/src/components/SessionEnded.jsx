// The session ended while a page was open: sign in again here, so the page and whatever was typed into it stay as they are.
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useAuth } from '../auth/AuthContext.jsx';
import { Dialog } from './kit/index.js';
import { ErrorText, Field, buttonClass, inputClass } from './ui.jsx';

export function SessionEnded() {
  const { user, expired, login } = useAuth();
  const [email, setEmail] = useState(user?.email ?? '');
  const [password, setPassword] = useState('');
  const again = useMutation({ mutationFn: () => login({ email: email.trim(), password }) });
  return (
    <Dialog open={expired} title="Your session ended" onClose={() => {}} dismissible={false}>
      <p className="mb-3 text-sm">
        Sign in again to continue. This page and what you typed on it are kept.
      </p>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!again.isPending) again.mutate();
        }}
      >
        <Field label="Email">
          {(p) => (
            <input
              {...p}
              type="email"
              autoComplete="email"
              className={`${inputClass} w-full`}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </Field>
        <Field label="Password">
          {(p) => (
            <input
              {...p}
              type="password"
              autoComplete="current-password"
              className={`${inputClass} w-full`}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <button className={buttonClass} disabled={again.isPending || !password}>
          Sign in
        </button>
        <ErrorText error={again.error} />
      </form>
    </Dialog>
  );
}
