// Production config must refuse every dev default secret, and a rotation overlap that repeats the current secret.
import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

/** @type {Record<string, string>} */
const REAL = {
  NODE_ENV: 'production',
  JWT_SECRET: 'a1f3c9d2e7b84a6f90c1d5e8b2a7f4c3',
  WEBHOOK_SECRET_SWIFTPAY: 'whsec_9f2c41aa77d0',
  WEBHOOK_SECRET_FLAKYPAY: 'whsec_5be018c3d9e2',
  WEBHOOK_SECRET_UPISLOW: 'whsec_c47d22f0b61a',
  AI_INTERNAL_TOKEN: 'k3Jx8v0Qp2mZr7Lw',
  SECRETS_ENCRYPTION_KEY: 'test-encryption-key-not-a-real-secret',
  DEMO_CONSOLE_MAIL: 'true', // production refuses console mail otherwise (consoleMailProduction.test.js)
};

describe('production config refuses dev defaults', () => {
  it('boots when every secret is a real value', () => {
    const config = loadConfig({ ...REAL });
    expect(config.NODE_ENV).toBe('production');
    expect(config.ALLOW_PRIVATE_WEBHOOK_URLS).toBe('false');
  });

  it('refuses to boot with no secrets at all', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/JWT_SECRET/);
  });

  it.each([
    ['JWT_SECRET', 'dev-only-secret-change-me'],
    ['JWT_SECRET', 'dev-only-change-me-please'], // the docker-compose fallback
    ['WEBHOOK_SECRET_SWIFTPAY', 'whsec_dev_swiftpay'],
    ['WEBHOOK_SECRET_FLAKYPAY', 'whsec_dev_flakypay'],
    ['WEBHOOK_SECRET_UPISLOW', 'whsec_dev_upislow'],
    ['AI_INTERNAL_TOKEN', 'dev-internal-token'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadConfig({ ...REAL, [name]: value })).toThrow(new RegExp(name));
  });

  it.each([
    ['WEBHOOK_SECRET_SWIFTPAY', 'WEBHOOK_SECRET_SWIFTPAY_PREVIOUS'],
    ['WEBHOOK_SECRET_FLAKYPAY', 'WEBHOOK_SECRET_FLAKYPAY_PREVIOUS'],
    ['WEBHOOK_SECRET_UPISLOW', 'WEBHOOK_SECRET_UPISLOW_PREVIOUS'],
  ])('rejects %s_PREVIOUS equal to the current secret', (current, previous) => {
    expect(() => loadConfig({ ...REAL, [previous]: REAL[current] })).toThrow(new RegExp(previous));
  });

  it('accepts a different previous secret during a rotation overlap', () => {
    expect(() =>
      loadConfig({ ...REAL, WEBHOOK_SECRET_SWIFTPAY_PREVIOUS: 'whsec_old_71ab9c' }),
    ).not.toThrow();
  });

  it('reports every problem at once', () => {
    expect(() =>
      loadConfig({
        ...REAL,
        JWT_SECRET: 'dev-only-secret-change-me',
        AI_INTERNAL_TOKEN: 'dev-internal-token',
      }),
    ).toThrow(/JWT_SECRET[\s\S]*AI_INTERNAL_TOKEN/);
  });

  it('does not apply outside production', () => {
    expect(() => loadConfig({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => loadConfig({ NODE_ENV: 'test' })).not.toThrow();
  });
});
