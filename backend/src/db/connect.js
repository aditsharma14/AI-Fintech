// Opens the Mongoose connection and makes sure unique indexes exist before serving.
import mongoose from 'mongoose';
import { ensureIndexes } from '../models/index.js';
import { applyJournalValidator } from './journalValidator.js';
import { JournalEntry } from '../models/journalEntry.js';

/**
 * @param {string} url @param {string} [dbName]
 * @param {{ applyValidator?: boolean }} [opts] applyValidator needs admin rights; the app user skips it
 */
export async function connectDb(url, dbName, opts = {}) {
  // autoIndex/autoCreate off so nothing implicitly creates the journal collection before its validator exists.
  await mongoose.connect(url, {
    ...(dbName ? { dbName } : {}),
    autoIndex: false,
    autoCreate: false,
    // Explicit retry/durability policy (D36): do not depend on driver defaults for money.
    retryWrites: true,
    retryReads: true,
    serverSelectionTimeoutMS: 30000,
    writeConcern: { w: 'majority' },
  });
  if (opts.applyValidator) {
    await applyJournalValidator(
      /** @type {import('mongodb').Db} */ (/** @type {unknown} */ (mongoose.connection.db)),
      JournalEntry.collection.name,
    );
  }
  await ensureIndexes();
}

export const disconnectDb = () => mongoose.disconnect();
