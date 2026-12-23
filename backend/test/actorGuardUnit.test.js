// assertActorActive rejects a missing or malformed id with the stable 401 (never a cast error), and does not fall back to "any key of this merchant".
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { User } from '../src/models/user.js';
import { assertActorActive } from '../src/services/actorGuard.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

/** @param {object} actor */
async function check(actor) {
  const session = await mongoose.startSession();
  try {
    return await assertActorActive(/** @type {any} */ (actor), session);
  } finally {
    await session.endSession();
  }
}

const REJECTED = {
  status: 401,
  code: 'ACTOR_NOT_ACTIVE',
  message: 'This credential is no longer active; authenticate again',
};

describe('assertActorActive input handling', () => {
  it('rejects an API-key actor with no key id even though the merchant has keys', async () => {
    const m = await registerMerchant(app);
    await request(app)
      .post('/api/v1/api-keys')
      .set({ Authorization: `Bearer ${m.token}` })
      .send({ name: 'k', scopes: ['payments:read'] });
    const actor = { merchantId: m.merchantId, userId: null, kind: 'apikey' };
    await expect(check(actor)).rejects.toMatchObject(REJECTED);
    await expect(check({ ...actor, keyId: 'not-an-object-id' })).rejects.toMatchObject(REJECTED);
  });

  it('rejects a user actor with no user id even though the merchant has users', async () => {
    const m = await registerMerchant(app);
    const actor = { merchantId: m.merchantId, kind: 'user', role: 'owner' };
    await expect(check({ ...actor, userId: null })).rejects.toMatchObject(REJECTED);
    await expect(check({ ...actor, userId: 'not-an-object-id' })).rejects.toMatchObject(REJECTED);
  });

  it('accepts the real owner of the merchant', async () => {
    const m = await registerMerchant(app);
    const userId = String((await User.findOne({ merchantId: m.merchantId }).lean())?._id);
    await expect(
      check({ merchantId: m.merchantId, userId, kind: 'user', role: 'owner' }),
    ).resolves.toBeUndefined();
  });
});
