// Payment: one attempt on one gateway. `status` may only change via paymentStateMachine.js (rule 3).
import mongoose from 'mongoose';
import { GATEWAYS } from '../lib/gateways.js';

export const PAYMENT_STATUSES = [
  'created',
  'pending',
  'captured',
  'failed',
  'expired',
  'partially_refunded',
  'refunded',
];

const intPaise = {
  type: Number,
  validate: { validator: Number.isSafeInteger, message: 'must be integer paise' },
};

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, required: true },
    gateway: { type: String, enum: GATEWAYS, required: true },
    amount: { ...intPaise, required: true, min: 1 },
    refundedAmount: { ...intPaise, default: 0, min: 0 },
    // Open plus lost disputes; refundedAmount + refundPending + disputedAmount <= amount unless a dispute opened on committed money.
    disputedAmount: { ...intPaise, default: 0, min: 0 },
    // Amount reserved by accepted-but-unconfirmed refunds; refundedAmount + refundPending <= amount always.
    refundPending: { ...intPaise, default: 0, min: 0 },
    // Set when the gateway reported a capture that does not match this payment (ADR D84): nobody expires or books it until a human resolves
    // the exception.
    captureHold: { type: { reason: String, at: Date }, _id: false },
    // What a human recorded when they ended a capture hold (customer_refunded_at_gateway | not_charged); read by the late-capture rule.
    captureOutcome: String,
    // Bumped whenever a dispute anomaly is raised or resolved, so a refund reservation (which also writes this document) conflicts with it.
    reviewVersion: { type: Number, default: 0 },
    currency: { type: String, required: true, default: 'INR' },
    status: { type: String, enum: PAYMENT_STATUSES, required: true, default: 'created' },
    // Optimistic-concurrency counter: every transition bumps it, so stale writers lose (rule 6).
    version: { type: Number, default: 0 },
    gatewayPaymentId: { type: String },
    checkoutUrl: { type: String },
    // Set once reconciliation has matched this capture to a gateway settlement and booked the payout.
    // Trace id of the request that created the payment, so worker jobs on it continue the same trace.
    traceId: { type: String },
    settledAt: { type: Date },
    // Net payout booked so far; below the net amount until a partial settlement is completed.
    settledNet: { type: Number, default: 0 },
    riskPending: { type: Boolean, default: true },
    // Salted hashes (per merchant) of caller-supplied risk identifiers: enough to count repeats, useless if leaked.
    riskContext: {
      type: { ipHash: String, deviceHash: String, tokenHash: String },
      default: undefined,
      _id: false,
    },
    riskScore: { type: Number },
    riskDecision: { type: String, enum: ['allow', 'review', 'block'] },
    riskReasons: { type: [String], default: undefined },
    // Version of the model that produced the score (schema.kind.hash), so a stored score can be tied to what made it.
    riskModelVersion: { type: String },
    expiresAt: { type: Date },
    history: {
      type: [{ from: String, to: String, reason: String, at: Date, _id: false }],
      default: [],
    },
  },
  { timestamps: true },
);
schema.index({ merchantId: 1, _id: -1 });
schema.index(
  { gateway: 1, gatewayPaymentId: 1 },
  { unique: true, partialFilterExpression: { gatewayPaymentId: { $type: 'string' } } },
);
schema.index({ status: 1, updatedAt: 1 });
// Payments waiting for an AI score (the risk scorer worker drains this set; see D26).
schema.index({ createdAt: 1 }, { partialFilterExpression: { riskPending: true } });
// At most one payment per order may hold (or be about to hold) the customer's money: double-charge guard (D21).
schema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ['created', 'pending', 'captured', 'partially_refunded', 'refunded'] },
    },
  },
);
export const Payment = mongoose.model('Payment', schema);
