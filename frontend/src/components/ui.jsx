// Shared UI pieces: status badge, page frame, accessible field, responsive table, dialog, loading/empty/error states.
import { useEffect, useId, useRef, useState } from 'react';

const COLORS = {
  captured: 'bg-green-100 text-green-800',
  refunded: 'bg-slate-200 text-slate-800',
  partially_refunded: 'bg-amber-100 text-amber-800',
  pending: 'bg-blue-100 text-blue-800',
  created: 'bg-slate-100 text-slate-700',
  failed: 'bg-red-100 text-red-800',
  expired: 'bg-slate-200 text-slate-600',
  delivered: 'bg-green-100 text-green-800',
  dead: 'bg-red-100 text-red-800',
  skipped: 'bg-slate-100 text-slate-600',
  processed: 'bg-green-100 text-green-800',
};

export function Badge({ value }) {
  return (
    <span className={`rounded px-2 py-0.5 text-xs font-medium ${COLORS[value] ?? 'bg-slate-100'}`}>
      {value}
    </span>
  );
}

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

export const ErrorText = ({ error }) =>
  error ? (
    <p role="alert" className="mt-2 text-sm text-red-700">
      {error.message}
    </p>
  ) : null;

export const inputClass = 'rounded border border-slate-300 bg-white px-2 py-1.5 text-sm';
export const buttonClass =
  'rounded bg-slate-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50';

/**
 * A labelled control: the label is tied by id, hint and error by aria-describedby, and the error is announced.
 * @param {{ label: string, hint?: string, error?: string, children: (p: { id: string, 'aria-describedby'?: string, 'aria-invalid'?: true }) => import('react').ReactNode }} props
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
        <p id={hintId} className="text-slate-600">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}

/** True below the md breakpoint; tracks viewport changes. jsdom has no matchMedia, which counts as wide. */
export function useNarrow() {
  const query = '(max-width: 767px)';
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return undefined;
    const on = (/** @type {MediaQueryListEvent} */ e) => setNarrow(e.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return narrow;
}

/**
 * Wide screens get a real table; narrow ones get one labelled card per row, so nothing scrolls sideways.
 * @param {{ caption: string, columns: Array<{ key: string, header: string, render?: (row: any) => import('react').ReactNode }>, rows: any[], rowKey: (row: any) => string }} props
 */
export function ResponsiveTable({ caption, columns, rows, rowKey }) {
  const narrow = useNarrow();
  const cell = (
    /** @type {any} */ row,
    /** @type {{ key: string, render?: (row: any) => import('react').ReactNode }} */ c,
  ) => (c.render ? c.render(row) : row[c.key]);
  if (narrow)
    return (
      <ul aria-label={caption} className="flex flex-col gap-3">
        {rows.map((r) => (
          <li key={rowKey(r)} className="rounded bg-white p-3 text-sm shadow">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              {columns.map((c) => (
                <div key={c.key} className="contents">
                  <dt className="text-slate-600">{c.header}</dt>
                  <dd className="break-words">{cell(r, c)}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    );
  return (
    <table className="w-full rounded bg-white text-left text-sm shadow">
      <caption className="sr-only">{caption}</caption>
      <thead className="border-b text-slate-600">
        <tr>
          {columns.map((c) => (
            <th key={c.key} scope="col" className="p-2">
              {c.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={rowKey(r)} className="border-b last:border-0">
            {columns.map((c) => (
              <td key={c.key} className="p-2">
                {cell(r, c)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export const Loading = ({ label = 'Loading…' }) => (
  <p role="status" className="text-slate-600">
    {label}
  </p>
);

export const EmptyState = ({ title, hint }) => (
  <div className="rounded border border-dashed bg-white p-6 text-center text-slate-600">
    <p className="font-medium text-slate-800">{title}</p>
    {hint && <p className="mt-1 text-sm">{hint}</p>}
  </div>
);

export const ErrorState = ({ error, onRetry }) => (
  <div role="alert" className="rounded border border-red-200 bg-red-50 p-4 text-sm text-red-800">
    <p>{error?.message ?? 'Something went wrong.'}</p>
    {onRetry && (
      <button className="mt-2 rounded border border-red-300 px-3 py-1" onClick={onRetry}>
        Try again
      </button>
    )}
  </div>
);

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Modal dialog: named by its title, focus moves inside, Tab wraps, Escape closes and focus returns to the opener.
 * @param {{ open: boolean, title: string, onClose: () => void, children: import('react').ReactNode }} props
 */
export function Dialog({ open, title, onClose, children }) {
  const ref = useRef(/** @type {HTMLDivElement | null} */ (null));
  const titleId = useId();
  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement;
    const box = ref.current;
    const first = box?.querySelector(FOCUSABLE);
    /** @type {HTMLElement | null} */ (first ?? box)?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [open]);
  if (!open) return null;
  /** @param {import('react').KeyboardEvent} e */
  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab' || !ref.current) return;
    const items = [...ref.current.querySelectorAll(FOCUSABLE)];
    if (items.length === 0) return e.preventDefault();
    const firstEl = /** @type {HTMLElement} */ (items[0]);
    const lastEl = /** @type {HTMLElement} */ (items[items.length - 1]);
    if (e.shiftKey && document.activeElement === firstEl) {
      e.preventDefault();
      lastEl.focus();
    } else if (!e.shiftKey && document.activeElement === lastEl) {
      e.preventDefault();
      firstEl.focus();
    }
  };
  return (
    <div className="fixed inset-0 z-10 flex items-center justify-center bg-black/40 p-4">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="w-full max-w-md rounded bg-white p-4 shadow-lg"
      >
        <h2 id={titleId} className="mb-3 text-lg font-semibold">
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}
