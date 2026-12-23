// Webhook signing secrets are encrypted at rest, rotate with an overlap, and never appear in plaintext in the database or in logs (D79).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { WebhookEndpoint } from '../src/models/webhookEndpoint.js';
import { pendingPayment } from './helpers/webhooks.js';
import { dispatchOutbox } from '../src/workers/outboxDispatcher.js';
import { verifySignature, SIGNATURE_HEADER } from '../src/lib/webhookSignature.js';
import { sealSecret, openSecret, keyIdOf } from '../src/lib/secretBox.js';
import { setSecretKeys } from '../src/lib/secretBox.js';
import { reencryptEndpointSecrets } from '../src/repositories/webhookEndpointRepo.js';
import { loadConfig } from '../src/config.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(async () => {
  setSecretKeys({ current: 'dev-only-secrets-encryption-key-change-me' });
  await stopTestApp();
});

const A = 'key-A-0123456789abcdef0123456789';
const B = 'key-B-0123456789abcdef0123456789';

describe('secretBox', () => {
  it('round-trips, uses a fresh IV every time, and tags the key id', () => {
    const one = sealSecret('whsec_abc', A);
    const two = sealSecret('whsec_abc', A);
    expect(one).not.toBe(two);
    expect(one).not.toContain('whsec_abc');
    expect(one.startsWith(`enc:v1:${keyIdOf(A)}:`)).toBe(true);
    expect(openSecret(one, [A])).toBe('whsec_abc');
  });

  it('refuses a wrong key and a tampered value (authenticated encryption)', () => {
    const sealed = sealSecret('whsec_abc', A);
    expect(() => openSecret(sealed, [B])).toThrow(/no key|cannot decrypt/i);
    const parts = sealed.split(':');
    parts[5] = Buffer.from('forged-bytes').toString('base64');
    expect(() => openSecret(parts.join(':'), [A])).toThrow(/cannot decrypt/i);
  });

  it('opens with the previous key during a rotation, and passes legacy plaintext through', () => {
    expect(openSecret(sealSecret('whsec_old', B), [A, B])).toBe('whsec_old');
    expect(openSecret('whsec_legacy_plain', [A])).toBe('whsec_legacy_plain');
  });
});

describe('webhook endpoint secrets at rest', () => {
  it('the database holds ciphertext, the merchant still receives the secret once, and deliveries are signed with it', async () => {
    const m = await registerMerchant(app);
    const auth = { Authorization: `Bearer ${m.token}` };
    const set = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set({ ...auth, 'Idempotency-Key': 'sar-1' })
      .send({ url: 'http://merchant.test/hooks' });
    const secret = set.body.data.secret;
    expect(secret).toMatch(/^whsec_/);

    const raw = await WebhookEndpoint.collection.findOne({
      merchantId: new (await import('mongoose')).default.Types.ObjectId(m.merchantId),
    });
    expect(String(raw?.secret).startsWith('enc:v1:')).toBe(true);
    expect(JSON.stringify(raw)).not.toContain(secret);

    // A delivery is signed with the decrypted secret.
    const payment = await pendingPayment(app, m.token, 1000);
    expect(payment.id).toBeTruthy();
    /** @type {Array<{ body: string, sig: string }>} */
    const sent = [];
    await dispatchOutbox({
      fetchImpl: /** @type {typeof fetch} */ (
        async (_u, init) => {
          const headers = /** @type {Record<string, string>} */ (init?.headers);
          sent.push({ body: String(init?.body), sig: headers[SIGNATURE_HEADER] });
          return new Response('', { status: 200 });
        }
      ),
    });
    const mine = sent.find((s) => JSON.parse(s.body).data?.paymentId === payment.id);
    expect(mine).toBeTruthy();
    expect(verifySignature(secret, mine?.sig, mine?.body ?? '')).toEqual({ ok: true });
    expect(
      (await OutboxEvent.countDocuments({ merchantId: m.merchantId, status: 'delivered' })) > 0,
    ).toBe(true);

    // Rotation keeps the old secret (also encrypted) for the overlap.
    const rotated = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set({ ...auth, 'Idempotency-Key': 'sar-2' })
      .send({ url: 'http://merchant.test/hooks', rotateSecret: true, overlapSeconds: 600 });
    const rawAfter = await WebhookEndpoint.collection.findOne({
      merchantId: new (await import('mongoose')).default.Types.ObjectId(m.merchantId),
    });
    expect(String(rawAfter?.previousSecret).startsWith('enc:v1:')).toBe(true);
    expect(JSON.stringify(rawAfter)).not.toContain(secret);
    expect(JSON.stringify(rawAfter)).not.toContain(rotated.body.data.secret);
  });

  it('key rotation: re-encrypting moves every secret to the new key without changing any secret', async () => {
    const m = await registerMerchant(app);
    const auth = { Authorization: `Bearer ${m.token}` };
    const set = await request(app)
      .put('/api/v1/webhook-endpoint')
      .set({ ...auth, 'Idempotency-Key': 'sar-3' })
      .send({ url: 'http://merchant.test/hooks' });
    const secret = set.body.data.secret;
    const oldKey = 'dev-only-secrets-encryption-key-change-me';

    setSecretKeys({ current: B, previous: oldKey }); // new key deployed, old one kept for reading
    expect((await reencryptEndpointSecrets()).updated).toBeGreaterThanOrEqual(1);
    const raw = await WebhookEndpoint.collection.findOne({
      merchantId: new (await import('mongoose')).default.Types.ObjectId(m.merchantId),
    });
    expect(String(raw?.secret).startsWith(`enc:v1:${keyIdOf(B)}:`)).toBe(true);
    expect((await reencryptEndpointSecrets()).updated).toBe(0); // second run changes nothing

    setSecretKeys({ current: B }); // old key retired
    const doc = await WebhookEndpoint.findOne({ merchantId: m.merchantId }).lean();
    expect(openSecret(String(doc?.secret), [B])).toBe(secret);
    setSecretKeys({ current: oldKey });
  });
});

describe('production config', () => {
  it('refuses the development encryption key', () => {
    const real = {
      NODE_ENV: 'production',
      JWT_SECRET: 'a1f3c9d2e7b84a6f90c1d5e8b2a7f4c3',
      WEBHOOK_SECRET_SWIFTPAY: 'whsec_9f2c41aa77d0',
      WEBHOOK_SECRET_FLAKYPAY: 'whsec_5be018c3d9e2',
      WEBHOOK_SECRET_UPISLOW: 'whsec_c47d22f0b61a',
      AI_INTERNAL_TOKEN: 'k3Jx8v0Qp2mZr7Lw',
      DEMO_CONSOLE_MAIL: 'true',
    };
    expect(() => loadConfig(real)).toThrow(/SECRETS_ENCRYPTION_KEY/);
    expect(() =>
      loadConfig({ ...real, SECRETS_ENCRYPTION_KEY: 'test-encryption-key-not-a-real-secret' }),
    ).not.toThrow();
  });
});
