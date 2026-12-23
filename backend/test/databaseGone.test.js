// Failure drill: the database connection is lost while the API keeps running; clients get 503, then the API recovers by itself (D79).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';

/** @type {import('express').Express} */
let app;
/** @type {string} */
let token;
beforeAll(async () => {
  ({ app } = await startTestApp());
  token = (await registerMerchant(app)).token;
});
afterAll(stopTestApp);

describe('connection lost, API still up', () => {
  it('calls made while disconnected answer 503 + Retry-After (not 500), /ready says not ready, and reconnecting heals it', async () => {
    mongoose.set('bufferTimeoutMS', 500); // do not wait the default 10 s inside the test
    const url = process.env.TEST_MONGO_URL ?? '';
    const dbName = mongoose.connection.name;
    await mongoose.disconnect();
    try {
      const during = await request(app)
        .get('/api/v1/payments')
        .set({ Authorization: `Bearer ${token}` });
      expect(during.status).toBe(503);
      expect(during.headers['retry-after']).toBe('5');
      expect(during.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect((await request(app).get('/api/v1/ready')).status).toBe(503);
      expect((await request(app).get('/api/v1/health')).status).toBe(200); // the process itself is alive
      const write = await request(app)
        .post('/api/v1/orders')
        .set({ Authorization: `Bearer ${token}`, 'Idempotency-Key': 'gone-1' })
        .send({ amount: 1000 });
      expect(write.status).toBe(503);
    } finally {
      await mongoose.connect(url, { dbName, autoIndex: false, autoCreate: false });
    }
    expect((await request(app).get('/api/v1/ready')).status).toBe(200);
    const after = await request(app)
      .get('/api/v1/payments')
      .set({ Authorization: `Bearer ${token}` });
    expect(after.status).toBe(200);
    // The write that failed left nothing behind, and retrying the same key now succeeds exactly once.
    const retry = await request(app)
      .post('/api/v1/orders')
      .set({ Authorization: `Bearer ${token}`, 'Idempotency-Key': 'gone-1' })
      .send({ amount: 1000 });
    expect(retry.status).toBe(201);
    expect(await checkInvariants()).toEqual([]);
    mongoose.set('bufferTimeoutMS', 10000);
  });
});
