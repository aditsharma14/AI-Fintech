// Persistence for the admin audit log; every read is scoped by merchantId (rule 7). Entries are never updated or deleted.
import { AuditEntry } from '../models/auditEntry.js';

/** @param {Record<string, unknown>} entry @param {import('mongoose').ClientSession} session */
export const add = (entry, session) => AuditEntry.create([entry], { session });

/** @param {string} merchantId @param {number} limit @param {string} [cursor] */
export const list = (merchantId, limit, cursor) =>
  AuditEntry.find({ merchantId, ...(cursor ? { _id: { $lt: cursor } } : {}) })
    .sort({ _id: -1 })
    .limit(limit)
    .lean();
