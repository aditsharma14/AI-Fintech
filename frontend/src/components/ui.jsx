// Shared UI pieces (page frame, accessible field, states) plus the F1 component kit re-exported under the names the pages already use.
import { useEffect, useId, useRef } from 'react';

export { Badge, Dialog, EmptyState } from './kit/index.js';
export { Table as ResponsiveTable } from './kit/index.js';

/** @param {{ title: string, actions?: import('react').ReactNode, children?: import('react').ReactNode }} props */
export function Page({ title, actions, children }) {
  return (
    <section>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">{title}</h1>
        {actions}
      </div>
      {children}
    </section>
  );
}

/**
 * The error of a failed action. When the submit button was disabled while it ran, the browser dropped focus on the page; the error takes
 * it,
 * so a keyboard or screen-reader user lands on what went wrong. Focus anywhere else is left alone.
 * @param {{ error?: { message?: string } | null }} props
 */
export function ErrorText({ error }) {
  const ref = useRef(/** @type {HTMLParagraphElement | null} */ (null));
  useEffect(() => {
    const at = document.activeElement;
    if (error && (at === null || at === document.body || /** @type {any} */ (at).disabled))
      ref.current?.focus();
  }, [error]);
  return error ? (
    <p ref={ref} tabIndex={-1} role="alert" className="mt-2 text-sm text-danger">
      {error.message}
    </p>
  ) : null;
}

export const inputClass = 'rounded border border-line bg-surface px-2 py-1.5 text-sm text-fg';
export const buttonClass =
  'rounded border border-transparent bg-primary px-3 py-1.5 text-sm font-medium text-primary-fg disabled:opacity-50';

/**
 * A labelled control: the label is tied by id, hint and error by aria-describedby, and the error is announced.
 * @param
 *   {{ label: string, hint?: string, error?: string,
 *     children: (p: { id: string, 'aria-describedby'?: string, 'aria-invalid'?: true }) => import('react').ReactNode }}
 *   props
 */
export function Field({ label, hint, error, children }) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ');
  return (
    <div className="flex flex-col gap-1 text-sm">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      {children({
        id,
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
        ...(error ? { 'aria-invalid': true } : {}),
      })}
      {hint && (
        <p id={hintId} className="text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export const Loading = ({ label = 'Loading…' }) => (
  <p role="status" className="text-muted">
    {label}
  </p>
);

/** @param {{ error?: { message?: string, status?: number } | null, onRetry?: () => void }} props */
export const ErrorState = ({ error, onRetry }) => (
  <div role="alert" className="rounded border border-danger bg-danger-bg p-4 text-sm text-danger">
    <p>
      {error?.status === 403
        ? 'You are not allowed to see this: your role does not include it. Ask an owner of the account.'
        : (error?.message ?? 'Something went wrong.')}
    </p>
    {onRetry && error?.status !== 403 && (
      <button className="mt-2 rounded border border-danger px-3 py-1" onClick={onRetry}>
        Try again
      </button>
    )}
  </div>
);
