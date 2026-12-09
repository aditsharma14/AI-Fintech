// Mock gateway settlement files (T+1) and bank statement; pure functions so tests and the HTTP endpoints share one format.
import { computeFees } from '../src/lib/fees.js';

const DAY_MS = 24 * 3600 * 1000;

/** @param {string} date YYYY-MM-DD (UTC) @returns {number} start of that day in ms */
export const dayStart = (date) => Date.parse(`${date}T00:00:00Z`);

/**
 * A row is a payment (positive), a refund or a chargeback (negative: money taken back from the payout). `paidNet` below `netAmount` is a partial payout.
 * @typedef {{ kind?: 'payment' | 'refund' | 'chargeback', gatewayPaymentId: string, reference: string, grossAmount: number, fee: number, gst: number, netAmount: number, paidNet?: number }} SettlementRow
 * @typedef {{ missing?: string[], duplicate?: string[], mismatch?: Array<{ reference: string, delta: number }>, partial?: Array<{ reference: string, paidNet: number }> }} Anomalies
 */

/**
 * Settlement file for `date`: every payment this gateway captured on the PREVIOUS UTC day, net of fee and GST.
 * Anomalies (by our payment reference) are injected into the FILE only; `trueRows` is what the bank actually pays.
 * @param {{ payments: Iterable<{ id: string, gateway: string, reference: string, amount: number, status: string, capturedAt?: number }>, refunds?: Array<{ gateway: string, gatewayPaymentId: string, reference: string, amount: number, processedAt: number }>, chargebacks?: Array<{ gateway: string, gatewayPaymentId: string, id: string, amount: number, at: number }>, gateway: string, date: string, anomalies?: Anomalies }} input
 * @returns {{ gateway: string, date: string, rows: SettlementRow[], trueRows: SettlementRow[] }}
 */
export function buildSettlementFile({
  payments,
  refunds = [],
  chargebacks = [],
  gateway,
  date,
  anomalies = {},
}) {
  const to = dayStart(date);
  const from = to - DAY_MS;
  /** @type {SettlementRow[]} */
  const trueRows = [];
  for (const p of payments) {
    if (p.gateway !== gateway || p.status !== 'captured' || p.capturedAt === undefined) continue;
    if (p.capturedAt < from || p.capturedAt >= to) continue;
    const { fee, gst } = computeFees(p.amount);
    trueRows.push({
      kind: 'payment',
      gatewayPaymentId: p.id,
      reference: p.reference,
      grossAmount: p.amount,
      fee,
      gst,
      netAmount: p.amount - fee - gst,
    });
  }
  // Negative lines: refunds the gateway processed in the window, and chargebacks it raised itself.
  for (const r of refunds) {
    if (r.gateway !== gateway || r.processedAt < from || r.processedAt >= to) continue;
    trueRows.push({
      kind: 'refund',
      gatewayPaymentId: r.gatewayPaymentId,
      reference: r.reference,
      grossAmount: -r.amount,
      fee: 0,
      gst: 0,
      netAmount: -r.amount,
    });
  }
  for (const c of chargebacks) {
    if (c.gateway !== gateway || c.at < from || c.at >= to) continue;
    trueRows.push({
      kind: 'chargeback',
      gatewayPaymentId: c.gatewayPaymentId,
      reference: c.id,
      grossAmount: -c.amount,
      fee: 0,
      gst: 0,
      netAmount: -c.amount,
    });
  }
  // A partial payout is real (the bank pays less now), not a file error, so it is part of the true rows.
  for (const r of trueRows) {
    const paidNet = anomalies.partial?.find((m) => m.reference === r.reference)?.paidNet;
    if (paidNet !== undefined) r.paidNet = paidNet;
  }
  /** @type {SettlementRow[]} */
  const rows = [];
  for (const r of trueRows) {
    if (anomalies.missing?.includes(r.reference)) continue;
    const delta = anomalies.mismatch?.find((m) => m.reference === r.reference)?.delta ?? 0;
    const row = { ...r, grossAmount: r.grossAmount + delta };
    rows.push(row);
    if (anomalies.duplicate?.includes(r.reference)) rows.push({ ...row });
  }
  return { gateway, date, rows, trueRows };
}

/** The bank credits one batch per gateway per day: the true net total, whatever the file says. */
/** @param {{ gateway: string, date: string, trueRows: SettlementRow[] }} file */
export const buildBankStatement = (file) => ({
  gateway: file.gateway,
  date: file.date,
  amount: file.trueRows.reduce((sum, r) => sum + (r.paidNet ?? r.netAmount), 0),
  reference: `batch:${file.gateway}:${file.date}`,
});
