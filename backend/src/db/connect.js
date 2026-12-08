// Opens the Mongoose connection and makes sure unique indexes exist before serving.
import mongoose from 'mongoose';
import { ensureIndexes } from '../models/index.js';

/** @param {string} url @param {string} [dbName] */
export async function connectDb(url, dbName) {
  await mongoose.connect(url, dbName ? { dbName } : {});
  await ensureIndexes();
}

export const disconnectDb = () => mongoose.disconnect();
