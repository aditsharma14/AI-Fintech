// Mongo collection validator: the database itself rejects unbalanced journal entries (rule 2).

/** Sum of line amounts for one side, as an aggregation expression. */
const sideTotal = (/** @type {string} */ side) => ({
  $sum: {
    $map: {
      input: { $filter: { input: '$lines', cond: { $eq: ['$$this.side', side] } } },
      in: '$$this.amount',
    },
  },
});

export const JOURNAL_VALIDATOR = {
  $expr: {
    $and: [{ $gte: [{ $size: '$lines' }, 2] }, { $eq: [sideTotal('debit'), sideTotal('credit')] }],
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
