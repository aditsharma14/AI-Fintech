// Small shared UI pieces: status badge, page frame, error text.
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
      <div className="mb-4 flex items-center justify-between">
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
