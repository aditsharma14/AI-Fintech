// The console mailer prints live reset and invite links, so production refuses to start with it unless a demo setting says so (audit round 2, item 9).
import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

const prod = {
  NODE_ENV: 'production',
  MONGO_URL: 'mongodb://x/y',
  JWT_SECRET: 'a-real-secret-value-0123456789abcdef',
  SECRETS_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  WEBHOOK_SECRET_SWIFTPAY: 'whsec_real_1_0123456789abcdef',
  WEBHOOK_SECRET_FLAKYPAY: 'whsec_real_2_0123456789abcdef',
  WEBHOOK_SECRET_UPISLOW: 'whsec_real_3_0123456789abcdef',
  METRICS_TOKEN: 'metrics-real-0123456789abcdef',
  AI_INTERNAL_TOKEN: 'ai-real-0123456789abcdef0123',
};

describe('console mail in production', () => {
  it('is refused by default', () => {
    expect(() => loadConfig(prod)).toThrow(/DEMO_CONSOLE_MAIL/);
  });
  it('is allowed only with the explicit demo setting', () => {
    expect(loadConfig({ ...prod, DEMO_CONSOLE_MAIL: 'true' }).DEMO_CONSOLE_MAIL).toBe('true');
  });
  it('needs no setting outside production', () => {
    expect(() => loadConfig({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => loadConfig({ NODE_ENV: 'test' })).not.toThrow();
  });
});
