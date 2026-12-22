// Auth tests: happy paths, wrong password, refresh rotation + reuse detection, roles, tenancy.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { startTestApp, stopTestApp, registerMerchant, setCookies } from './helpers/testApp.js';
import { vi } from 'vitest';
import { User } from '../src/models/user.js';
import { RefreshToken } from '../src/models/refreshToken.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const cookieOf = (/** @type {{headers: Record<string, unknown>}} */ res) =>
  setCookies(res)[0].split(';')[0];

describe('login timing', () => {
  it('an unknown email costs one bcrypt compare, with the same response as a wrong password', async () => {
    const m = await registerMerchant(app, 'known@example.com');
    const spy = vi.spyOn(bcrypt, 'compare');
    try {
      const wrong = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: m.email, password: 'wrong-password' });
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();
      const unknown = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'nobody-here@example.com', password: 'wrong-password' });
      expect(spy).toHaveBeenCalledTimes(1);
      const hash = String(spy.mock.calls[0][1]);
      expect(hash).toMatch(/^\$2[aby]\$\d\d\$/); // a real hash at a real cost, not a short-circuit
      expect(unknown.status).toBe(401);
      expect(unknown.status).toBe(wrong.status);
      expect(unknown.body.error).toEqual(wrong.body.error);
    } finally {
      spy.mockRestore();
    }
  });

  it('a correct password for an unknown email still fails, and the dummy never matches', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'ghost@example.com', password: 'correct-horse-1' });
    expect(res.status).toBe(401);
  });
});

describe('register / login', () => {
  it('registers a merchant + owner and sets an httpOnly refresh cookie', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ merchantName: 'Acme', email: 'Owner@Example.com', password: 'correct-horse-1' });
    expect(res.status).toBe(201);
    expect(res.body.data.user.role).toBe('owner');
    expect(res.body.data.user.email).toBe('owner@example.com');
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.refreshToken).toBeUndefined();
    const setCookie = setCookies(res)[0];
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
  });

  it('rejects a duplicate email with 409', async () => {
    await registerMerchant(app, 'dup@example.com');
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ merchantName: 'B', email: 'dup@example.com', password: 'correct-horse-1' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('stores a bcrypt hash, never the password', async () => {
    await registerMerchant(app, 'hash@example.com');
    const user = await User.findOne({ email: 'hash@example.com' });
    expect(user?.passwordHash).not.toContain('correct-horse-1');
    expect(await bcrypt.compare('correct-horse-1', user?.passwordHash ?? '')).toBe(true);
  });

  it('logs in with the right password and rejects the wrong one', async () => {
    await registerMerchant(app, 'login@example.com');
    const good = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'login@example.com', password: 'correct-horse-1' });
    expect(good.status).toBe(200);
    const bad = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'login@example.com', password: 'wrong-password' });
    expect(bad.status).toBe(401);
    const unknown = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'wrong-password' });
    expect(unknown.body.error.message).toBe(bad.body.error.message);
  });

  it('rejects invalid input with 400 VALIDATION_ERROR', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ merchantName: '', email: 'nope', password: 'short' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

/** Pretend the rotations happened `seconds` ago. @param {string} merchantId @param {number} seconds */
const ageRotations = (merchantId, seconds) =>
  RefreshToken.updateMany(
    { merchantId, revokedAt: { $ne: null } },
    { $set: { revokedAt: new Date(Date.now() - seconds * 1000) } },
  );

describe('refresh rotation', () => {
  it('a rotated token presented again within the grace window is a lost response, not theft: it gets a fresh token and the session lives', async () => {
    const m = await registerMerchant(app);
    const first = m.cookie[0].split(';')[0];
    const rotated = await request(app).post('/api/v1/auth/refresh').set('Cookie', first);
    expect(rotated.status).toBe(200);
    // The browser never saw that response (navigation aborted it), so it retries with the old cookie.
    const retry = await request(app).post('/api/v1/auth/refresh').set('Cookie', first);
    expect(retry.status).toBe(200);
    expect(retry.body.data.accessToken).toBeTruthy();
    expect(cookieOf(retry)).not.toBe(first);
    expect(
      (await request(app).post('/api/v1/auth/refresh').set('Cookie', cookieOf(retry))).status,
    ).toBe(200);
  });

  it('after logout the grace window gives nothing: the old token is refused', async () => {
    const m = await registerMerchant(app);
    const first = m.cookie[0].split(';')[0];
    const rotated = await request(app).post('/api/v1/auth/refresh').set('Cookie', first);
    await request(app).post('/api/v1/auth/logout').set('Cookie', cookieOf(rotated)).expect(200);
    await request(app).post('/api/v1/auth/refresh').set('Cookie', first).expect(401);
  });

  it('rotates the refresh token and detects reuse of the old one', async () => {
    const m = await registerMerchant(app);
    const first = m.cookie[0].split(';')[0];
    const rotated = await request(app).post('/api/v1/auth/refresh').set('Cookie', first);
    expect(rotated.status).toBe(200);
    expect(rotated.body.data.accessToken).toBeTruthy();
    const second = cookieOf(rotated);
    expect(second).not.toBe(first);

    await ageRotations(m.merchantId, 60); // past the reuse grace window: this is no longer a benign retry
    const replay = await request(app).post('/api/v1/auth/refresh').set('Cookie', first);
    expect(replay.status).toBe(401);
    // Reuse revoked the whole family, so the legitimately rotated token is dead too.
    const afterReplay = await request(app).post('/api/v1/auth/refresh').set('Cookie', second);
    expect(afterReplay.status).toBe(401);
  });

  it('logout revokes the refresh token', async () => {
    const m = await registerMerchant(app);
    const cookie = m.cookie[0].split(';')[0];
    await request(app).post('/api/v1/auth/logout').set('Cookie', cookie).expect(200);
    await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie).expect(401);
  });

  it('logout also kills the access token already issued (revocation list, D61)', async () => {
    const m = await registerMerchant(app);
    const cookie = m.cookie[0].split(';')[0];
    const call = () =>
      request(app).get('/api/v1/ledger/balances').set('Authorization', `Bearer ${m.token}`);
    await call().expect(200);
    await request(app).post('/api/v1/auth/logout').set('Cookie', cookie).expect(200);
    await call().expect(401);
  });

  it('a replayed refresh token revokes the access tokens of that session too', async () => {
    const m = await registerMerchant(app);
    const first = m.cookie[0].split(';')[0];
    const rotated = await request(app).post('/api/v1/auth/refresh').set('Cookie', first);
    const newAccess = rotated.body.data.accessToken;
    await ageRotations(m.merchantId, 60); // past the reuse grace window
    await request(app).post('/api/v1/auth/refresh').set('Cookie', first).expect(401); // replay
    await request(app)
      .get('/api/v1/ledger/balances')
      .set('Authorization', `Bearer ${newAccess}`)
      .expect(401);
  });

  it('revoking one session leaves the same user other sessions alone', async () => {
    const a = await registerMerchant(app);
    const second = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: a.email, password: 'correct-horse-1' });
    await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', a.cookie[0].split(';')[0])
      .expect(200);
    await request(app)
      .get('/api/v1/ledger/balances')
      .set('Authorization', `Bearer ${second.body.data.accessToken}`)
      .expect(200);
  });

  it('rejects an access token without a session id', async () => {
    const m = await registerMerchant(app);
    const jwt = (await import('jsonwebtoken')).default;
    const legacy = jwt.sign({ mid: m.merchantId, role: 'owner' }, 'dev-only-secret-change-me', {
      subject: 'someone',
      algorithm: 'HS256',
      expiresIn: 60,
    });
    await request(app)
      .get('/api/v1/ledger/balances')
      .set('Authorization', `Bearer ${legacy}`)
      .expect(401);
  });

  it('refresh without a cookie is 401', async () => {
    await request(app).post('/api/v1/auth/refresh').expect(401);
  });
});

describe('api keys, roles and tenancy', () => {
  it('requires authentication', async () => {
    await request(app).get('/api/v1/api-keys').expect(401);
    await request(app).get('/api/v1/api-keys').set('Authorization', 'Bearer junk').expect(401);
  });

  it('shows the key secret once and stores only a hash', async () => {
    const m = await registerMerchant(app);
    const created = await request(app)
      .post('/api/v1/api-keys')
      .set('Authorization', `Bearer ${m.token}`)
      .send({ name: 'server' });
    expect(created.status).toBe(201);
    const secret = created.body.data.secret;
    expect(secret).toMatch(/^ak_/);
    const list = await request(app)
      .get('/api/v1/api-keys')
      .set('Authorization', `Bearer ${m.token}`);
    expect(JSON.stringify(list.body)).not.toContain(secret);
    // The key authenticates server-to-server calls.
    const viaKey = await request(app).get('/api/v1/api-keys').set('X-API-Key', secret);
    expect(viaKey.status).toBe(200);
    await request(app).get('/api/v1/api-keys').set('X-API-Key', 'ak_wrong').expect(401);
  });

  it('API keys cannot manage keys (role 403)', async () => {
    const m = await registerMerchant(app);
    const created = await request(app)
      .post('/api/v1/api-keys')
      .set('Authorization', `Bearer ${m.token}`)
      .send({ name: 'k' });
    const res = await request(app)
      .post('/api/v1/api-keys')
      .set('X-API-Key', created.body.data.secret)
      .send({ name: 'k2' });
    expect(res.status).toBe(403);
  });

  it('a viewer gets 403 on key management', async () => {
    const m = await registerMerchant(app);
    await User.create({
      merchantId: m.merchantId,
      email: 'viewer@example.com',
      passwordHash: await bcrypt.hash('correct-horse-1', 4),
      role: 'viewer',
    });
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'viewer@example.com', password: 'correct-horse-1' });
    const res = await request(app)
      .post('/api/v1/api-keys')
      .set('Authorization', `Bearer ${login.body.data.accessToken}`)
      .send({ name: 'x' });
    expect(res.status).toBe(403);
    const read = await request(app)
      .get('/api/v1/api-keys')
      .set('Authorization', `Bearer ${login.body.data.accessToken}`);
    expect(read.status).toBe(403);
  });

  it("another merchant's key is 404 and the key stays active", async () => {
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    const created = await request(app)
      .post('/api/v1/api-keys')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ name: 'a-key' });
    const res = await request(app)
      .delete(`/api/v1/api-keys/${created.body.data.id}`)
      .set('Authorization', `Bearer ${b.token}`);
    expect(res.status).toBe(404);
    await request(app)
      .get('/api/v1/api-keys')
      .set('X-API-Key', created.body.data.secret)
      .expect(200);
    const mine = await request(app)
      .delete(`/api/v1/api-keys/${created.body.data.id}`)
      .set('Authorization', `Bearer ${a.token}`);
    expect(mine.status).toBe(200);
    await request(app)
      .get('/api/v1/api-keys')
      .set('X-API-Key', created.body.data.secret)
      .expect(401);
  });

  it('a body merchantId cannot override the token merchant (rejected, creates nothing)', async () => {
    const a = await registerMerchant(app);
    const b = await registerMerchant(app);
    const created = await request(app)
      .post('/api/v1/api-keys')
      .set('Authorization', `Bearer ${a.token}`)
      .send({ name: 'k', merchantId: b.merchantId });
    // D73: the body schema is strict, so a smuggled merchantId is refused outright instead of silently ignored.
    expect(created.status).toBe(400);
    expect(created.body.error.code).toBe('VALIDATION_ERROR');
    for (const who of [a, b]) {
      const list = await request(app)
        .get('/api/v1/api-keys')
        .set('Authorization', `Bearer ${who.token}`);
      expect(list.body.data).toHaveLength(0);
    }
  });
});
