// Starts one real mongod as a replica set (transactions need it); test files get their own database.
import { MongoMemoryReplSet } from 'mongodb-memory-server';

/** @type {MongoMemoryReplSet | undefined} */
let replSet;

export async function setup() {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.TEST_MONGO_URL = replSet.getUri();
}

export async function teardown() {
  await replSet?.stop();
}
