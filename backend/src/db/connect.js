// Opens the Mongoose connection and makes sure unique indexes exist before serving.
import mongoose from 'mongoose';
import { ensureIndexes } from '../models/index.js';
import { applyJournalValidator } from './journalValidator.js';
import { JournalEntry } from '../models/journalEntry.js';

/** The host list of a Mongo URL with the credentials and query removed. @param {string} url */
function hostsOf(url) {
  const m = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/.exec(url);
  return m ? m[1] : 'the configured host';
}

/**
 * @param {string} url @param {string} [dbName]
 * @param {{ applyValidator?: boolean, serverSelectionTimeoutMS?: number }} [opts] applyValidator needs admin rights; the app user skips it
 */
export async function connectDb(url, dbName, opts = {}) {
  // autoIndex/autoCreate off so nothing implicitly creates the journal collection before its validator exists.
  try {
    await mongoose.connect(url, {
      ...(dbName ? { dbName } : {}),
      autoIndex: false,
      autoCreate: false,
      // Explicit retry/durability policy (D36): do not depend on driver defaults for money.
      retryWrites: true,
      retryReads: true,
      serverSelectionTimeoutMS: opts.serverSelectionTimeoutMS ?? 30000,
      writeConcern: { w: 'majority' },
    });
  } catch (err) {
    // The driver's own message can echo the connection string; name only the host so credentials never reach a log.
    throw new Error(
      `Cannot reach MongoDB at ${hostsOf(url)}: check MONGO_URL and that the database is running`,
      {
        cause: err instanceof Error ? { name: err.name } : undefined,
      },
    );
  }
  if (opts.applyValidator) {
    await applyJournalValidator(
      /** @type {import('mongodb').Db} */ (/** @type {unknown} */ (mongoose.connection.db)),
      JournalEntry.collection.name,
    );
  }
  await ensureIndexes();
}

export const disconnectDb = () => mongoose.disconnect();
