// Gateway fee and GST computation in integer paise (rule 1); one place so ledger docs and tests agree.

const FEE_BPS = 200; // 2.00%
const GST_PERCENT = 18;

/** Round-half-up integer division. */
const divRound = (/** @type {number} */ n, /** @type {number} */ d) =>
  Math.floor((n + Math.floor(d / 2)) / d);

/** @param {number} amount paise @returns {{ fee: number, gst: number }} */
export function computeFees(amount) {
  const fee = divRound(amount * FEE_BPS, 10000);
  const gst = divRound(fee * GST_PERCENT, 100);
  return { fee, gst };
}
