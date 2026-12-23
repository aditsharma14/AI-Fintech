// Operator tool: `node scripts/backup.js dump <dir>` or `node scripts/backup.js restore <dir>` (restore needs an empty, set-up database).
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { dumpDatabase, restoreDatabase } from '../src/db/backup.js';

const [mode, dir] = process.argv.slice(2);
if (!['dump', 'restore'].includes(mode) || !dir) {
  console.error('usage: node scripts/backup.js dump|restore <directory>');
  process.exit(2);
}
await mongoose.connect(loadConfig().MONGO_URL);
const db = /** @type {import('mongodb').Db} */ (/** @type {unknown} */ (mongoose.connection.db));
try {
  const counts = await (mode === 'dump' ? dumpDatabase(db, dir) : restoreDatabase(db, dir));
  console.log(`${mode} done`, counts);
} catch (err) {
  console.error(err instanceof Error ? err.message : 'failed');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
