// Button (F1): one place for variants, sizes and the loading state; always a real <button> with a type.
const VARIANTS = {
  primary: 'bg-primary text-primary-fg border-transparent',
  secondary: 'bg-surface text-fg border-line',
  danger: 'bg-danger-bg text-danger border-danger',
  ghost: 'bg-transparent text-fg border-transparent',
};
const SIZES = { sm: 'px-2 py-1 text-xs', md: 'px-3 py-1.5 text-sm' };

/**
 * @param
 * {import('react').ButtonHTMLAttributes<HTMLButtonElement> & { variant?: keyof typeof VARIANTS, size?: keyof typeof SIZES,
 *     loading?: boolean }}
 * props
 */
export function Button({
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled,
  type = 'button',
  className = '',
  children,
  ...rest
}) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`inline-flex items-center justify-center gap-2 rounded border font-medium disabled:opacity-50 ${VARIANTS[variant]} ${SIZES[size]} ${className}`}
      {...rest}
    >
      {loading ? (
        <span
          aria-hidden="true"
          className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent"
        />
      ) : null}
      {children}
    </button>
  );
}
