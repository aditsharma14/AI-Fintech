// Form controls (F1): Input, Select and Textarea share one look and the invalid state; labels come from Field.
const BASE = 'rounded border bg-surface px-2 py-1.5 text-sm text-fg';
const tone = (/** @type {boolean | undefined} */ invalid) =>
  invalid ? 'border-danger' : 'border-line';

/** @param {import('react').InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }} props */
export function Input({ invalid, className = '', ...rest }) {
  return (
    <input
      aria-invalid={invalid || undefined}
      className={`${BASE} ${tone(invalid)} ${className}`}
      {...rest}
    />
  );
}

/** @param {import('react').SelectHTMLAttributes<HTMLSelectElement> & { invalid?: boolean }} props */
export function Select({ invalid, className = '', children, ...rest }) {
  return (
    <select
      aria-invalid={invalid || undefined}
      className={`${BASE} ${tone(invalid)} ${className}`}
      {...rest}
    >
      {children}
    </select>
  );
}

/** @param {import('react').TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }} props */
export function Textarea({ invalid, className = '', ...rest }) {
  return (
    <textarea
      aria-invalid={invalid || undefined}
      className={`${BASE} ${tone(invalid)} ${className}`}
      {...rest}
    />
  );
}
