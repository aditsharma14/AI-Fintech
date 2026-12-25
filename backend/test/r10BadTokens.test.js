// A broken or truncated link says the same thing as an unknown one, never a validation message about the token's length (audit round 6, batch D: R9).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp } from './helpers/testApp.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

describe('a link whose token is too short', () => {
  it('a reset link is "not valid", like any unknown one', async () => {
    const res = await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ token: 'abc', password: 'a-long-enough-password' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'RESET_INVALID',
      message: 'This reset link is not valid',
    });
  });

  it('an invitation is "not valid", like any unknown one', async () => {
    const res = await request(app)
      .post('/api/v1/auth/invites/accept')
      .send({ token: 'abc', password: 'a-long-enough-password' });
    expect(res.body.error?.code).toBe('INVITE_INVALID');
  });
});
