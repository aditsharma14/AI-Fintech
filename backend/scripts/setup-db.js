// One-shot DB setup (compose `dbsetup` service): journal validator, restricted app role and user.
import { MongoClient } from 'mongodb';
import { applyJournalValidator } from '../src/db/journalValidator.js';
import { setupAppUser } from '../src/db/appRole.js';
import { JournalEntry } from '../src/models/journalEntry.js';

const required = (/** @type {string} */ name) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};

const client = new MongoClient(required('MONGO_ADMIN_URL'));
await client.connect();
const dbName = process.env.MONGO_DB ?? 'aegis';
await applyJournalValidator(client.db(dbName), JournalEntry.collection.name);
await setupAppUser(client.db('admin'), {
  dbName,
  user: required('MONGO_APP_USER'),
  password: required('MONGO_APP_PASSWORD'),
});
await client.close();
console.log('db setup complete');
