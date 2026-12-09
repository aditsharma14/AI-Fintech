// Mongo collection validator: the database itself rejects unbalanced journal entries (rule 2).

import { ACCOUNT_CODES } from '../lib/chartOfAccounts.js';

/** Sum of line amounts for one side, as an aggregation expression. */
const sideTotal = (/** @type {string} */ side) => ({
  $sum: {
    $map: {
      input: { $filter: { input: '$lines', cond: { $eq: ['$$this.side', side] } } },
      in: '$$this.amount',
    },
  },
});

/** Every amount is a whole number (the driver stores large integers as doubles, so a type check alone is not enough). */
const allWholeNumbers = {
  $allElementsTrue: {
    $map: { input: '$lines', in: { $eq: [{ $trunc: '$$this.amount' }, '$$this.amount'] } },
  },
};

export const JOURNAL_VALIDATOR = {
  // Shape: account codes and sides come from fixed sets, amounts are numbers >= 1 (positive, non-zero).
  $jsonSchema: {
    bsonType: 'object',
    required: ['lines'],
    properties: {
      lines: {
        bsonType: 'array',
        minItems: 2,
        items: {
          bsonType: 'object',
          required: ['account', 'side', 'amount'],
          properties: {
            account: { enum: ACCOUNT_CODES },
            side: { enum: ['debit', 'credit'] },
            amount: { bsonType: ['int', 'long', 'double', 'decimal'], minimum: 1 },
          },
        },
      },
    },
  },
  // Arithmetic: whole numbers, and debits equal credits.
  $expr: {
    $and: [
      { $gte: [{ $size: '$lines' }, 2] },
      allWholeNumbers,
      { $eq: [sideTotal('debit'), sideTotal('credit')] },
    ],
  },
};

/**
 * Creates the journal collection with the validator, or updates it if it exists. Needs admin-level
 * privileges (collMod), so it runs in setup, not in the app's restricted connection.
 * @param {import('mongodb').Db} db
 * @param {string} collection
 */
export async function applyJournalValidator(db, collection) {
  const existing = await db.listCollections({ name: collection }).toArray();
  if (existing.length === 0) {
    await db.createCollection(collection, {
      validator: JOURNAL_VALIDATOR,
      validationAction: 'error',
    });
  } else {
    await db.command({
      collMod: collection,
      validator: JOURNAL_VALIDATOR,
      validationAction: 'error',
    });
  }
}
