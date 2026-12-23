// Admin audit log: an action and its audit entry commit together or not at all (same transaction).
import { runTransaction } from '../db/transaction.js';
import { buildPage } from '../lib/pagination.js';
import { currentTraceId } from '../lib/trace.js';
import * as repo from '../repositories/auditRepo.js';
import { assertActorActive } from './actorGuard.js';

/** @typedef {import('./actorGuard.js').Actor} Actor */
/** @typedef {{ action: string, target: { type: string, id: string }, before?: unknown, after?: unknown }} Change */

/**
 * Runs an administrative action in a transaction. `fn` receives the session and a `record` function that writes the audit
 * entry inside that same transaction; if either the action or the entry fails, neither is kept.
 * @template T
 * @param {Actor} actor @param {string} name low-cardinality transaction label
 * @param {(tx: { session: import('mongoose').ClientSession, record: (change: Change) => Promise<unknown> }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function audited(actor, name, fn) {
  return runTransaction(name, async (session) => {
    await assertActorActive(actor, session); // revoked or demoted since authentication: no change, no audit entry
    return fn({
      session,
      record: (change) =>
        repo.add(
          {
            merchantId: actor.merchantId,
            actor: {
              kind: actor.kind,
              id: actor.kind === 'apikey' ? (actor.keyId ?? 'unknown') : String(actor.userId),
            },
            ...change,
            traceId: currentTraceId(),
          },
          session,
        ),
    });
  });
}

/** @param {{ _id: unknown, actor?: unknown, action: string, target?: unknown, before?: unknown, after?: unknown, createdAt?: Date }} e */
const view = (e) => ({
  id: String(e._id),
  actor: e.actor,
  action: e.action,
  target: e.target,
  before: e.before ?? null,
  after: e.after ?? null,
  createdAt: e.createdAt,
});

/** @param {string} merchantId @param {{ limit: number, cursor?: string }} q */
export async function listAudit(merchantId, q) {
  const page = buildPage(await repo.list(merchantId, q.limit + 1, q.cursor), q.limit);
  return { items: page.items.map(view), nextCursor: page.nextCursor };
}
