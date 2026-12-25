// Gauges derived from the database on each scrape, so they are right across every API and worker process.
import { Payment } from '../models/payment.js';
import { WebhookEvent } from '../models/webhookEvent.js';
import { OutboxEvent } from '../models/outboxEvent.js';
import { Refund } from '../models/refund.js';
import { ReconException } from '../models/reconException.js';
import { BalanceDelta } from '../models/balanceDelta.js';
import { GatewayCommand } from '../models/gatewayCommand.js';

/**
 * The two operations these gauges need from a Mongoose model.
 * @typedef {{
 *   aggregate(pipeline: Record<string, unknown>[]): PromiseLike<Array<{ _id: Record<string, unknown>, n: number }>>,
 * findOne(match: Record<string, unknown>):
 * { sort(by: Record<string, 1>): { select(field: string): { lean(): PromiseLike<Record<string, string | number | Date> | null> } } },
 * }} Countable
 */

/**
 * Mongoose's `Model<T>` is generic over each schema and not assignable between schemas, so the one place that narrows a
 * model to what the gauges use is here.
 * @param {unknown} model @returns {Countable}
 */
const countable = (model) => /** @type {Countable} */ (model);

/**
 * @param {Countable} model
 * @param {string[]} fields group-by fields
 * @returns {Promise<Array<{ labels: Record<string, string>, value: number }>>}
 */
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
/** @param {Countable} model @param {Record<string, unknown>} match @param {string} field */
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

/**
 * @param {string} name
 * @param {string} help
 * @param {import('../lib/metrics.js').Family['samples']} samples
 * @returns {import('../lib/metrics.js').Family}
 */
const gauge = (name, help, samples) => ({ name, help, type: 'gauge', samples });

/** A label-less single sample. @param {number} value */
const one = (value) => [{ labels: {}, value }];

/** The counts the metrics need, in parallel. */
async function loadCounts() {
  const [payments, webhooks, outbox, refunds, recon, commands] = await Promise.all([
    countsBy(countable(Payment), ['gateway', 'status']),
    countsBy(countable(WebhookEvent), ['status']),
    countsBy(countable(OutboxEvent), ['status']),
    countsBy(countable(Refund), ['status']),
    countsBy(countable(ReconException), ['reason'], { status: 'open' }),
    countsBy(countable(GatewayCommand), ['type', 'status']),
  ]);
  return { payments, webhooks, outbox, refunds, recon, commands };
}

/** The age of the oldest waiting item of each kind, and the unfolded balance deltas, in parallel. */
async function loadAges() {
  const [deferredAge, outboxAge, refundAge, deltas, commandAge] = await Promise.all([
    oldestAge(countable(WebhookEvent), { status: 'deferred' }, 'createdAt'),
    oldestAge(countable(OutboxEvent), { status: 'pending' }, 'createdAt'),
    oldestAge(countable(Refund), { status: { $in: ['pending', 'unknown'] } }, 'updatedAt'),
    unfoldedDeltas(),
    oldestAge(
      countable(GatewayCommand),
      { status: { $in: ['intent', 'sent', 'unknown'] } },
      'updatedAt',
    ),
  ]);
  return { deferredAge, outboxAge, refundAge, deltas, commandAge };
}

/** Every database read the metrics need. */
async function loadFacts() {
  const [counts, ages] = await Promise.all([loadCounts(), loadAges()]);
  return { ...counts, ...ages };
}

/** @param {Awaited<ReturnType<typeof loadFacts>>} f @returns {import('../lib/metrics.js').Family[]} */
function gatewayAndWebhookGauges(f) {
  const { payments, webhooks, deferredAge, commands, commandAge } = f;
  return [
    gauge(
      'aegis_gateway_commands_by_status',
      'Outbound gateway commands by type and status (intent = call may not have completed).',
      commands,
    ),
    gauge(
      'aegis_gateway_command_oldest_open_age_seconds',
      'Age of the oldest gateway command that is not settled (crash recovery lag).',
      one(commandAge),
    ),
    gauge(
      'aegis_payments_by_status',
      'Payments by gateway and status (outcomes by gateway).',
      payments,
    ),
    gauge(
      'aegis_webhook_events_by_status',
      'Inbound gateway webhook events by processing status.',
      webhooks,
    ),
    gauge(
      'aegis_webhook_oldest_deferred_age_seconds',
      'Age of the oldest deferred webhook (webhook backlog lag).',
      one(deferredAge),
    ),
  ];
}

/** @param {Awaited<ReturnType<typeof loadFacts>>} f @returns {import('../lib/metrics.js').Family[]} */
function outboxAndLedgerGauges(f) {
  const { outbox, refunds, recon, outboxAge, refundAge, deltas } = f;
  return [
    gauge(
      'aegis_outbox_events_by_status',
      'Outbox events by status (dead = dead letters).',
      outbox,
    ),
    gauge(
      'aegis_outbox_oldest_pending_age_seconds',
      'Age of the oldest undelivered outbox event (outbox backlog).',
      one(outboxAge),
    ),
    gauge('aegis_refunds_by_status', 'Refunds by status (unknown = awaiting resolution).', refunds),
    gauge(
      'aegis_refund_oldest_unsettled_age_seconds',
      'Age of the oldest pending or unknown refund (stuck refunds).',
      one(refundAge),
    ),
    gauge('aegis_recon_open_exceptions', 'Open reconciliation exceptions by reason.', recon),
    gauge(
      'aegis_balance_unfolded_deltas',
      'Balance deltas not yet folded into snapshots (checkpoint backlog).',
      one(deltas.count),
    ),
    gauge(
      'aegis_balance_oldest_unfolded_age_seconds',
      'Age of the oldest unfolded balance delta (checkpoint lag).',
      one(deltas.age),
    ),
  ];
}

/** @returns {Promise<import('../lib/metrics.js').Family[]>} */
export async function collectMetrics() {
  const f = await loadFacts();
  return [...gatewayAndWebhookGauges(f), ...outboxAndLedgerGauges(f)];
}
