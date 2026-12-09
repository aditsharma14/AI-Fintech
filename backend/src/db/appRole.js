// Defines the restricted Mongo role the app runs as: journal collection is insert + find only (rule 2).
import mongoose from 'mongoose';
import '../models/index.js';
import { JournalEntry } from '../models/journalEntry.js';
import { Payment } from '../models/payment.js';

export const APP_ROLE = 'aegisApp';

/** @param {string} dbName */
export function appPrivileges(dbName) {
  const journal = JournalEntry.collection.name;
  // Derived from the registered models, so a new collection is covered automatically.
  // The live payment stream (F3) opens a change stream on payments, so that one collection also gets `changeStream`.
  const watched = Payment.collection.name;
  const others = Object.values(mongoose.models)
    .map((m) => m.collection.name)
    .filter((name) => name !== journal);
  return [
    { resource: { db: dbName, collection: '' }, actions: ['listCollections'] },
    // No update / remove here: a posted entry can never change, even if app code has a bug.
    {
      resource: { db: dbName, collection: journal },
      actions: ['find', 'insert', 'createIndex', 'createCollection', 'listIndexes'],
    },
    ...others.map((collection) => ({
      resource: { db: dbName, collection },
      actions: [
        'find',
        'insert',
        'update',
        'remove',
        'createIndex',
        'createCollection',
        'listIndexes',
        ...(collection === watched ? ['changeStream'] : []),
      ],
    })),
  ];
}

/**
 * Creates (or updates) the role and the app user. Run with admin credentials.
 * @param {import('mongodb').Db} adminDb the `admin` database
 * @param {{ dbName: string, user: string, password: string }} opts
 */
export async function setupAppUser(adminDb, opts) {
  const privileges = appPrivileges(opts.dbName);
  const roles = await adminDb.command({ rolesInfo: APP_ROLE });
  if (roles.roles.length === 0)
    await adminDb.command({ createRole: APP_ROLE, privileges, roles: [] });
  else await adminDb.command({ updateRole: APP_ROLE, privileges, roles: [] });
  const users = await adminDb.command({ usersInfo: opts.user });
  const spec = { pwd: opts.password, roles: [{ role: APP_ROLE, db: 'admin' }] };
  if (users.users.length === 0) await adminDb.command({ createUser: opts.user, ...spec });
  else await adminDb.command({ updateUser: opts.user, ...spec });
}
