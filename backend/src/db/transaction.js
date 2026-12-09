// Single entry point for Mongo transactions: explicit retry policy plus attempt/retry counters (D34).
import mongoose from 'mongoose';
import { incCounter } from '../lib/metrics.js';
import { logger } from '../lib/logger.js';

/**
 * Retry and durability policy for every transaction (D36). Majority write concern means an acknowledged commit survives
 * a primary step-down (an election cannot roll it back); snapshot reads give each attempt a consistent view.
 * The driver retries a callback that fails with TransientTransactionError (write conflict, "not primary" during an
 * election) and a commit with UnknownTransactionCommitResult, together for at most 120 s; after that the error reaches
 * the caller, and idempotency keys plus the workers' re-drives make a client retry safe.
 */
export const TRANSACTION_OPTIONS = /** @type {const} */ ({
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
});

/**
 * Runs `fn` inside withTransaction on an existing session. The driver retries the callback on TransientTransactionError
 * (write conflicts, failover step-down) and the commit on UnknownTransactionCommitResult, for up to 120 s (fixed by the
 * driver); every callback invocation after the first is counted as a retry. `fn` must be safe to run more than once:
 * all its writes go through the session and are rolled back before a retry, but in-memory results must be reset.
 * @param {import('mongoose').ClientSession} session
 * @param {string} name low-cardinality label, e.g. 'capture'
 * @param {() => Promise<void>} fn
 * @param {Parameters<import('mongoose').ClientSession['withTransaction']>[1]} [options]
 */
export async function withCountedTransaction(session, name, fn, options) {
  let attempts = 0;
  await session.withTransaction(
    async () => {
      attempts += 1;
      incCounter('aegis_txn_attempts_total', { name });
      if (attempts > 1) incCounter('aegis_txn_retries_total', { name });
      await fn();
    },
    { ...TRANSACTION_OPTIONS, ...options },
  );
  if (attempts > 1) logger.warn({ txn: name, txnAttempts: attempts }, 'transaction retried');
}

/**
 * Opens a session, runs `fn` in a counted transaction, returns its result.
 * @template T
 * @param {string} name
 * @param {(session: import('mongoose').ClientSession) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function runTransaction(name, fn) {
  const session = await mongoose.startSession();
  /** @type {T | undefined} */
  let result;
  try {
    await withCountedTransaction(session, name, async () => {
      result = await fn(session);
    });
    return /** @type {T} */ (result);
  } finally {
    await session.endSession();
  }
}
