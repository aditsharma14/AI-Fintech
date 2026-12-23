// Child process for the no-secrets-in-logs test: runs sensitive flows with every log level on and reports the secrets it used.
import { writeFileSync } from 'node:fs';
import request from 'supertest';
import { connectDb } from '../../src/db/connect.js';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/app.js';
import { fakeGateway } from './fakeGateway.js';

const job = JSON.parse(process.env.JOB ?? '{}');
await connectDb(job.url, job.dbName);
const config = loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4' });
const app = createApp(config, { gatewayClient: fakeGateway() });
const password = 'Sup3r-secret-pw-for-log-test';
const email = `leak${Date.now()}@example.com`;

const reg = await request(app)
  .post('/api/v1/auth/register')
  .send({ merchantName: 'Leak', email, password });
const accessToken = reg.body.data.accessToken;
const cookie = (reg.headers['set-cookie'] ?? []).join(';');
const auth = { Authorization: `Bearer ${accessToken}` };
await request(app).post('/api/v1/auth/login').send({ email, password });
await request(app)
  .post('/api/v1/auth/login')
  .send({ email, password: `${password}-wrong` });
const key = await request(app)
  .post('/api/v1/api-keys')
  .set({ ...auth, 'Idempotency-Key': 'k1' })
  .send({ name: 'ci', scopes: ['payments:read'] });
const hook = await request(app)
  .put('/api/v1/webhook-endpoint')
  .set({ ...auth, 'Idempotency-Key': 'k2' })
  .send({ url: 'http://merchant.test/h' });
const rotated = await request(app)
  .put('/api/v1/webhook-endpoint')
  .set({ ...auth, 'Idempotency-Key': 'k3' })
  .send({ url: 'http://merchant.test/h', rotateSecret: true });
await request(app).get('/api/v1/payments').set({ Authorization: 'Bearer not.a.token' });
await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
await request(app)
  .post('/api/v1/auth/register')
  .set('content-type', 'application/json')
  .send('{"password":"' + password + '", broken');
await request(app)
  .post('/api/v1/webhooks/swiftpay')
  .set('content-type', 'application/json')
  .set('x-aegis-signature', 'forged-signature-value')
  .send('{"id":"e1"}');
await request(app)
  .get('/api/v1/payments')
  .set({ Authorization: `Bearer ${key.body.data.secret}` });

writeFileSync(
  job.out,
  JSON.stringify({
    password,
    accessToken,
    refreshCookie: cookie.match(/=([^;]+)/)?.[1],
    apiKey: key.body.data.secret,
    hookSecret: hook.body.data.secret,
    rotatedSecret: rotated.body.data.secret,
    jwt: config.JWT_SECRET,
    encryptionKey: config.SECRETS_ENCRYPTION_KEY,
    forgedSignature: 'forged-signature-value',
  }),
);
process.exit(0);
