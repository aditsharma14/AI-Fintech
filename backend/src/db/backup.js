// Logical backup and restore as one canonical-EJSON line per document; restore goes through the journal validator.
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import readline from 'node:readline';
import { BSON } from 'mongodb';

const { EJSON } = BSON;

const BATCH = 500;

/** @param {import('mongodb').Db} db @returns {Promise<string[]>} */
async function collectionNames(db) {
  const all = await db.listCollections({}, { nameOnly: true }).toArray();
  return all.map((c) => c.name).filter((n) => !n.startsWith('system.'));
}

/**
 * Writes `<collection>.jsonl` for every collection. Canonical EJSON keeps int, long and date types exact.
 * @param {import('mongodb').Db} db @param {string} dir
 * @returns {Promise<Record<string, number>>} documents written per collection
 */
export async function dumpDatabase(db, dir) {
  await mkdir(dir, { recursive: true });
  /** @type {Record<string, number>} */
  const counts = {};
  for (const name of await collectionNames(db)) {
    const out = createWriteStream(path.join(dir, `${name}.jsonl`));
    let n = 0;
    for await (const doc of db.collection(name).find({})) {
      if (!out.write(`${EJSON.stringify(doc, { relaxed: false })}\n`)) await once(out, 'drain');
      n++;
    }
    out.end();
    await once(out, 'finish');
    counts[name] = n;
  }
  return counts;
}

/**
 * Loads every `<collection>.jsonl` into an EMPTY database; a document the validator rejects stops the restore.
 * @param {import('mongodb').Db} db @param {string} dir
 * @returns {Promise<Record<string, number>>} documents restored per collection
 */
export async function restoreDatabase(db, dir) {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl'));
  for (const f of files) {
    const name = f.slice(0, -'.jsonl'.length);
    if ((await db.collection(name).estimatedDocumentCount()) > 0)
      throw new Error(`Refusing to restore: collection ${name} is not empty`);
  }
  /** @type {Record<string, number>} */
  const counts = {};
  for (const f of files) {
    const name = f.slice(0, -'.jsonl'.length);
    const rl = readline.createInterface({ input: createReadStream(path.join(dir, f)) });
    /** @type {import('mongodb').Document[]} */
    let batch = [];
    let n = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      try {
        await db.collection(name).insertMany(batch, { ordered: true });
      } catch (err) {
        const code = /** @type {{ code?: number }} */ (err).code;
        if (code === 121) {
          throw new Error(
            `Restore stopped: a document in ${name} failed validation (the dump is damaged or tampered)`,
          );
        }
        throw err;
      }
      n += batch.length;
      batch = [];
    };
    for await (const line of rl) {
      if (line.trim() === '') continue;
      batch.push(EJSON.parse(line, { relaxed: false }));
      if (batch.length >= BATCH) await flush();
    }
    await flush();
    counts[name] = n;
  }
  return counts;
}
