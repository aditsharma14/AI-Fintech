// Gauges derived from the database on each scrape, so they are right across every API and worker process.
import { Payment } from '../models/payment.js';
import { WebhookEvent } from '../models/webhookEvent.js';
import { OutboxEvent } from '../models/outboxEvent.js';
import { Refund } from '../models/refund.js';
import { ReconException } from '../models/reconException.js';
import { BalanceDelta } from '../models/balanceDelta.js';
import { GatewayCommand } from '../models/gatewayCommand.js';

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

/** Checkpoint lag: how many deltas await folding and how old the oldest is (its ObjectId carries its creation time). */
async function unfoldedDeltas() {
  const [count, oldest] = await Promise.all([
    BalanceDelta.countDocuments({ folded: false }),
    BalanceDelta.findOne({ folded: false }).sort({ _id: 1 }).select('_id').lean(),
  ]);
  const age = oldest ? Math.max(0, (Date.now() - oldest._id.getTimestamp().getTime()) / 1000) : 0;
  return { count, age };
}

/** @returns {Promise<import('../lib/metrics.js').Family[]>} */
export async function collectMetrics() {
  const [
    payments,
    webhooks,
    outbox,
    refunds,
    recon,
    deferredAge,
    outboxAge,
    refundAge,
    deltas,
    commands,
    commandAge,
  ] = await Promise.all([
    countsBy(Payment, ['gateway', 'status']),
    countsBy(WebhookEvent, ['status']),
    countsBy(OutboxEvent, ['status']),
    countsBy(Refund, ['status']),
    countsBy(ReconException, ['reason'], { status: 'open' }),
    oldestAge(WebhookEvent, { status: 'deferred' }, 'createdAt'),
    oldestAge(OutboxEvent, { status: 'pending' }, 'createdAt'),
    oldestAge(Refund, { status: { $in: ['pending', 'unknown'] } }, 'updatedAt'),
    unfoldedDeltas(),
    countsBy(GatewayCommand, ['type', 'status']),
    oldestAge(GatewayCommand, { status: { $in: ['intent', 'sent', 'unknown'] } }, 'updatedAt'),
  ]);
  return [
    {
      name: 'aegis_gateway_commands_by_status',
      help: 'Outbound gateway commands by type and status (intent = call may not have completed).',
      type: 'gauge',
      samples: commands,
    },
    {
      name: 'aegis_gateway_command_oldest_open_age_seconds',
      help: 'Age of the oldest gateway command that is not settled (crash recovery lag).',
      type: 'gauge',
      samples: [{ labels: {}, value: commandAge }],
    },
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
    {
      name: 'aegis_balance_unfolded_deltas',
      help: 'Balance deltas not yet folded into snapshots (checkpoint backlog).',
      type: 'gauge',
      samples: [{ labels: {}, value: deltas.count }],
    },
    {
      name: 'aegis_balance_oldest_unfolded_age_seconds',
      help: 'Age of the oldest unfolded balance delta (checkpoint lag).',
      type: 'gauge',
      samples: [{ labels: {}, value: deltas.age }],
    },
  ];
}
