// Gauges derived from the database on each scrape, so they are right across every API and worker process.
import { Payment } from '../models/payment.js';
import { WebhookEvent } from '../models/webhookEvent.js';
import { OutboxEvent } from '../models/outboxEvent.js';
import { Refund } from '../models/refund.js';
import { ReconException } from '../models/reconException.js';

/** @param {import('mongoose').Model<any>} model @param {string[]} fields group-by fields @returns {Promise<Array<{ labels: Record<string, string>, value: number }>>} */
async function countsBy(model, fields, match = {}) {
  const rows = await model.aggregate([
    { $match: match },
    { $group: { _id: Object.fromEntries(fields.map((f) => [f, `$${f}`])), n: { $sum: 1 } } },
  ]);
  return rows.map((r) => ({
    labels: Object.fromEntries(fields.map((f) => [f, String(r._id[f])])),
    value: r.n,
  }));
}

/** Seconds since the oldest matching document's date field; 0 when none. */
/** @param {import('mongoose').Model<any>} model @param {Record<string, unknown>} match @param {string} field */
async function oldestAge(model, match, field) {
  const doc = await model
    .findOne(match)
    .sort({ [field]: 1 })
    .select(field)
    .lean();
  const at = doc?.[field];
  return at ? Math.max(0, (Date.now() - new Date(at).getTime()) / 1000) : 0;
}

/** @returns {Promise<import('../lib/metrics.js').Family[]>} */
export async function collectMetrics() {
  const [payments, webhooks, outbox, refunds, recon, deferredAge, outboxAge, refundAge] =
    await Promise.all([
      countsBy(Payment, ['gateway', 'status']),
      countsBy(WebhookEvent, ['status']),
      countsBy(OutboxEvent, ['status']),
      countsBy(Refund, ['status']),
      countsBy(ReconException, ['reason'], { status: 'open' }),
      oldestAge(WebhookEvent, { status: 'deferred' }, 'createdAt'),
      oldestAge(OutboxEvent, { status: 'pending' }, 'createdAt'),
      oldestAge(Refund, { status: { $in: ['pending', 'unknown'] } }, 'updatedAt'),
    ]);
  return [
    {
      name: 'aegis_payments_by_status',
      help: 'Payments by gateway and status (outcomes by gateway).',
      type: 'gauge',
      samples: payments,
    },
    {
      name: 'aegis_webhook_events_by_status',
      help: 'Inbound gateway webhook events by processing status.',
      type: 'gauge',
      samples: webhooks,
    },
    {
      name: 'aegis_webhook_oldest_deferred_age_seconds',
      help: 'Age of the oldest deferred webhook (webhook backlog lag).',
      type: 'gauge',
      samples: [{ labels: {}, value: deferredAge }],
    },
    {
      name: 'aegis_outbox_events_by_status',
      help: 'Outbox events by status (dead = dead letters).',
      type: 'gauge',
      samples: outbox,
    },
    {
      name: 'aegis_outbox_oldest_pending_age_seconds',
      help: 'Age of the oldest undelivered outbox event (outbox backlog).',
      type: 'gauge',
      samples: [{ labels: {}, value: outboxAge }],
    },
    {
      name: 'aegis_refunds_by_status',
      help: 'Refunds by status (unknown = awaiting resolution).',
      type: 'gauge',
      samples: refunds,
    },
    {
      name: 'aegis_refund_oldest_unsettled_age_seconds',
      help: 'Age of the oldest pending or unknown refund (stuck refunds).',
      type: 'gauge',
      samples: [{ labels: {}, value: refundAge }],
    },
    {
      name: 'aegis_recon_open_exceptions',
      help: 'Open reconciliation exceptions by reason.',
      type: 'gauge',
      samples: recon,
    },
  ];
}
