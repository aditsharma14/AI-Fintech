// Money helpers for the UI: integer paise only, never floats and never parseFloat (rule 1).

/** @param {number} paise @returns {string} e.g. 123456 -> "₹1,234.56", -5 -> "-₹0.05" (en-IN lakh grouping, sign kept) */
export function formatPaise(paise) {
  const abs = Math.abs(paise);
  const rupees = Math.trunc(abs / 100);
  const rest = String(abs % 100).padStart(2, '0');
  return `${paise < 0 ? '-' : ''}₹${rupees.toLocaleString('en-IN')}.${rest}`;
}

/**
 * Converts what a person typed ("499", "499.5", "499.50") to integer paise by string handling, not float math.
 * @param {string} text @returns {number | null} null when it is not a valid positive amount
 */
export function rupeesToPaise(text) {
  const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const paise = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0');
  return paise > 0 && Number.isSafeInteger(paise) ? paise : null;
}
