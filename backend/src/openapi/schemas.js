// Zod schemas for every response body: the single source of the OpenAPI document and of the contract test (B3).
import { z } from 'zod';
import { PAYMENT_STATUSES } from '../models/payment.js';
import { GATEWAYS } from '../lib/gateways.js';

const id = z.string().regex(/^[0-9a-f]{24}$/);
const date = z.iso.datetime();
export const paise = z.number().int();
const nullableDate = date.nullable();

/** Successful envelope around `data`; `meta` is an object (empty, or the page info for lists). */
export const okEnvelope = (/** @type {z.ZodType} */ data, meta = z.object({})) =>
  z.object({ success: z.literal(true), data, error: z.null(), meta });

/** The page info every list response carries. */
export const pageMeta = z.object({ nextCursor: id.nullable(), limit: z.number().int() });

/** Every error response, whatever the status. */
export const errorEnvelope = z.object({
  success: z.literal(false),
  data: z.null(),
  error: z.object({ code: z.string(), message: z.string() }),
  meta: z.object({}).loose(),
});

const lines = z.array(
  z.object({ account: z.string(), side: z.enum(['debit', 'credit']), amount: paise }),
);

export const session = z.object({
  accessToken: z.string(),
  user: z.object({ id, email: z.string(), role: z.string(), merchantId: id }),
});
export const apiKey = z.object({
  id,
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(z.string()),
  createdAt: date,
  revoked: z.boolean(),
  expiresAt: date.nullable(),
});
export const apiKeyCreated = apiKey.extend({ secret: z.string() });
export const apiKeyRotated = apiKeyCreated.extend({ replaces: id });
export const auditEntry = z.object({
  id,
  actor: z.object({ kind: z.enum(['user', 'apikey']), id: z.string() }),
  action: z.string(),
  target: z.object({ type: z.string(), id: z.string() }),
  before: z.unknown().nullable(),
  after: z.unknown().nullable(),
  createdAt: date,
});
export const order = z.object({
  id,
  amount: paise,
  currency: z.string(),
  receipt: z.string().nullable(),
  status: z.enum(['created', 'paid']),
  createdAt: date,
});
export const payment = z.object({
  id,
  orderId: id,
  gateway: z.enum(GATEWAYS),
  amount: paise,
  refundedAmount: paise,
  refundPending: paise,
  disputedAmount: paise,
  refundableAmount: paise,
  currency: z.string(),
  status: z.enum(/** @type {[string, ...string[]]} */ (PAYMENT_STATUSES)),
  captureHold: z.object({ reason: z.string(), at: date.nullable() }).nullable(),
  gatewayPaymentId: z.string().nullable(),
  checkoutUrl: z.string().nullable(),
  riskScore: z.number().nullable(),
  riskDecision: z.string().nullable(),
  riskReasons: z.array(z.string()),
  riskModelVersion: z.string().nullable(),
  createdAt: date,
  updatedAt: date,
});
export const member = z.object({
  id,
  email: z.string(),
  role: z.enum(['owner', 'developer', 'viewer']),
  createdAt: date,
});
export const invite = z.object({
  id,
  email: z.string(),
  role: z.enum(['developer', 'viewer']),
  expiresAt: date,
  createdAt: date,
});
export const team = z.object({ members: z.array(member), invites: z.array(invite) });
export const inviteCreated = invite.extend({ token: z.string() });
export const inviteLookup = z.object({
  email: z.string(),
  role: z.enum(['developer', 'viewer']),
  businessName: z.string(),
});
export const dispute = z.object({
  id,
  paymentId: id,
  gateway: z.string(),
  gatewayDisputeId: z.string(),
  amount: paise,
  status: z.enum(['opened', 'won', 'lost']),
  heldAmount: paise,
  overcommitted: z.boolean(),
  createdAt: date,
  closedAt: date.nullable(),
});
export const disputeDetail = dispute.extend({
  payment: z
    .object({
      id,
      status: z.string(),
      currency: z.string(),
      amount: paise,
      refundedAmount: paise,
      disputedAmount: paise,
      refundableAmount: paise,
    })
    .nullable(),
});
export const refund = z.object({
  id,
  paymentId: id,
  amount: paise,
  status: z.enum(['pending', 'unknown', 'processed', 'failed']),
  reason: z.string().nullable(),
  held: z.boolean(),
  createdAt: date,
});
export const ledgerEntry = z.object({
  id,
  reference: z.string(),
  reversalOf: id.nullable(),
  lines,
  createdAt: date,
});
export const paymentDetail = payment.extend({
  timeline: z.array(
    z.object({
      from: z.string().nullable(),
      to: z.string(),
      reason: z.string().optional(),
      at: date,
    }),
  ),
  refunds: z.array(refund.omit({ paymentId: true })),
  underReview: z.boolean(),
  reviewReason: z.string().nullable(),
  ledgerEntries: z.array(ledgerEntry.omit({ reference: true })),
});
export const balances = z.object({
  currency: z.string(),
  accounts: z.array(
    z.object({
      account: z.string(),
      type: z.string(),
      normalSide: z.enum(['debit', 'credit']),
      debit: paise,
      credit: paise,
      balance: paise,
    }),
  ),
  totalDebit: paise,
  totalCredit: paise,
  balanced: z.boolean(),
});
export const webhookEndpoint = z.object({ url: z.string(), secretPrefix: z.string() });
export const webhookEndpointWithSecret = webhookEndpoint.extend({ secret: z.string().nullable() });
export const delivery = z.object({
  id,
  type: z.string(),
  paymentId: z.string(),
  status: z.enum(['pending', 'delivered', 'dead', 'skipped']),
  attempts: z.number().int(),
  nextAttemptAt: nullableDate,
  lastError: z.string().nullable(),
  createdAt: date,
});
export const deliveryDetail = delivery.extend({
  payload: z.unknown(),
  attemptLog: z.array(z.object({}).loose()),
});
export const reconException = z.object({
  id,
  gateway: z.string(),
  date: z.string(),
  reason: z.string(),
  reference: z.string(),
  // The payment a refund review is about (a held capture or a dispute anomaly names it as its reference).
  paymentId: id.nullable(),
  expected: z.number().nullable(),
  actual: z.number().nullable(),
  expectedCurrency: z.string().nullable(),
  actualCurrency: z.string().nullable(),
  gatewayRef: z.string().nullable(),
  // Every distinct figure the gateway reported while the review was open; a person books one of them.
  reports: z.array(z.object({ amount: z.number().nullable(), currency: z.string().nullable() })),
  // What the payment can still refund, in its own currency, on a refund review.
  refundable: z.number().nullable(),
  refundableCurrency: z.string().nullable(),
  status: z.enum(['open', 'resolved']),
  note: z.string().nullable(),
  outcome: z.string().nullable(),
  createdAt: date,
});
export const copilotAnswer = z.object({
  answerable: z.boolean(),
  answer: z.string(),
  sentences: z.array(z.object({ text: z.string(), cites: z.array(z.string()) })),
  retrieved: z.array(z.string()),
  dropped: z.number().int(),
});
export const investigation = z.object({
  id,
  subjectType: z.enum(['payment', 'refund']),
  subjectId: z.string(),
  paymentId: z.string(),
  rootCause: z.string(),
  summary: z.string(),
  evidence: z.array(z.string()),
  proposal: z.object({ action: z.string(), targetId: z.string().nullable(), reason: z.string() }),
  steps: z.number().int(),
  status: z.enum(['proposed', 'none', 'approved', 'rejected']),
  decidedAt: date.nullable(),
  note: z.string().nullable(),
  createdAt: date,
});
export const evidencePack = z.object({
  id,
  paymentId: z.string(),
  reason: z.string(),
  claims: z.array(z.object({ text: z.string(), cites: z.array(z.string()) })),
  facts: z.array(z.object({ id: z.string(), kind: z.string(), text: z.string() })),
  dropped: z.number().int(),
  edited: z.boolean(),
  status: z.enum(['draft', 'exported']),
  exportedAt: date.nullable(),
  createdAt: date,
});
export const evidencePackExport = evidencePack.extend({ markdown: z.string() });
export const health = z.object({ status: z.string() });
export const ready = z.object({ status: z.string(), mongo: z.string() });
export const webhookReceipt = z.object({ duplicate: z.boolean(), status: z.string() });
