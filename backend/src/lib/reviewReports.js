// The reports a review keeps about one gateway refund: each distinct amount and currency the gateway named, oldest first.

/** @typedef {{ amount: number | null, currency: string | null, at?: Date | null }} Report */

/** @param {{ amount?: number | null, currency?: string | null }} a @param {{ amount?: number | null, currency?: string | null }} b */
export const sameFigures = (a, b) =>
  (a.amount ?? null) === (b.amount ?? null) && (a.currency ?? null) === (b.currency ?? null);

/**
 * Every report on a review. A review from before reports were kept has one: its own figures.
 * @param {{ reports?: Array<{ amount?: number | null, currency?: string | null, at?: Date | null }> | null, actual?: number | null,
 *   actualCurrency?: string | null }} ex
 * @returns {Report[]}
 */
export function reportsOf(ex) {
  const kept = ex.reports ?? [];
  if (kept.length === 0)
    return [{ amount: ex.actual ?? null, currency: ex.actualCurrency ?? null }];
  return kept.map((r) => ({
    amount: r.amount ?? null,
    currency: r.currency ?? null,
    at: r.at ?? null,
  }));
}
