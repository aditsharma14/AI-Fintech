// Journal entry: ONE document with embedded lines, so balance is checked on a single atomic write.
import mongoose from 'mongoose';
import { ACCOUNT_CODES } from '../lib/chartOfAccounts.js';

const lineSchema = new mongoose.Schema(
  {
    account: { type: String, enum: ACCOUNT_CODES, required: true },
    side: { type: String, enum: ['debit', 'credit'], required: true },
    amount: {
      type: Number,
      required: true,
      validate: {
        validator: Number.isSafeInteger,
        message: 'amount must be a safe integer (paise)',
      },
      min: 1,
    },
  },
  { _id: false },
);

const schema = new mongoose.Schema(
  {
    merchantId: { type: mongoose.Schema.Types.ObjectId, required: true },
    currency: { type: String, required: true, default: 'INR' },
    reference: { type: String, required: true },
    idempotencyKey: { type: String },
    reversalOf: { type: mongoose.Schema.Types.ObjectId },
    reason: { type: String },
    lines: {
      type: [lineSchema],
      validate: [
        {
          validator: (/** @type {unknown[]} */ l) => l.length >= 2,
          message: 'entry needs at least 2 lines',
        },
        {
          // JS-level check; the same rule is enforced again by the collection validator in Mongo.
          validator: (/** @type {{side: string, amount: number}[]} */ lines) => {
            const sum = (/** @type {string} */ side) =>
              lines.filter((l) => l.side === side).reduce((t, l) => t + l.amount, 0);
            return sum('debit') === sum('credit');
          },
          message: 'debits must equal credits',
        },
      ],
    },
  },
  // autoCreate off: the collection is created with its balance validator by applyJournalValidator.
  { timestamps: { createdAt: true, updatedAt: false }, autoCreate: false },
);

// Defense in depth: the app refuses to modify posted entries even before Mongo roles are consulted.
for (const op of [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
]) {
  schema.pre(/** @type {'updateOne'} */ (op), () => {
    throw new Error('journal entries are immutable; post a reversing entry instead');
  });
}

schema.index(
  { merchantId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);
// One reversal per entry, enforced by the database rather than by a read-then-write check.
schema.index(
  { reversalOf: 1 },
  { unique: true, partialFilterExpression: { reversalOf: { $type: 'objectId' } } },
);
schema.index({ merchantId: 1, createdAt: -1 });

export const JournalEntry = mongoose.model('JournalEntry', schema);
