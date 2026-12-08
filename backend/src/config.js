// Parses environment variables once, with defaults safe for dev and tests only.
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  MONGO_URL: z.string().default('mongodb://127.0.0.1:27017/aegis?replicaSet=rs0'),
  JWT_SECRET: z.string().min(16).default('dev-only-secret-change-me'),
  MOCKGW_URL: z.string().default('http://localhost:4000'),
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().default(5000),
  BCRYPT_COST: z.coerce.number().int().min(4).max(14).default(10),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .default(15 * 60),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .default(7 * 24 * 3600),
});

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {z.infer<typeof schema>}
 */
export function loadConfig(env = process.env) {
  const config = schema.parse(env);
  if (config.NODE_ENV === 'production' && config.JWT_SECRET === 'dev-only-secret-change-me') {
    throw new Error('JWT_SECRET must be set in production');
  }
  return config;
}

/** @typedef {ReturnType<typeof loadConfig>} Config */
