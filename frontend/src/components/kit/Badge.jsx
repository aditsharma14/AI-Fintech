// Badge (F1): a tone, or a status word mapped to a tone. Colour is never the only signal: the word is always shown.
const TONES = {
  ok: 'bg-ok-bg text-ok',
  warn: 'bg-warn-bg text-warn',
  danger: 'bg-danger-bg text-danger',
  info: 'bg-info-bg text-info',
  neutral: 'bg-subtle text-muted',
};
export const STATUS_TONE = {
  captured: 'ok',
  delivered: 'ok',
  processed: 'ok',
  approved: 'ok',
  partially_refunded: 'warn',
  unknown: 'warn',
  proposed: 'warn',
  pending: 'info',
  failed: 'danger',
  dead: 'danger',
  rejected: 'danger',
};

/** @param {{ value?: string, tone?: keyof typeof TONES, children?: import('react').ReactNode }} props */
export function Badge({ value, tone, children }) {
  const t = /** @type {keyof typeof TONES} */ (
    tone ?? STATUS_TONE[/** @type {keyof typeof STATUS_TONE} */ (value ?? '')] ?? 'neutral'
  );
  return (
    <span className={`rounded px-2 py-0.5 text-xs font-medium ${TONES[t]}`}>
      {children ?? value}
    </span>
  );
}
