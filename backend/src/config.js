// Parses environment variables once, with defaults safe for dev and tests only.
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  MONGO_URL: z.string().default('mongodb://127.0.0.1:27017/aegis?replicaSet=rs0'),
  // Encrypts webhook signing secrets in the database. Rotate by setting the new key here and the old one in _PREVIOUS, then run
  // scripts/reencrypt-secrets.js.
  SECRETS_ENCRYPTION_KEY: z.string().min(16).default('dev-only-secrets-encryption-key-change-me'),
  SECRETS_ENCRYPTION_KEY_PREVIOUS: z.string().min(16).optional(),
  // Razorpay TEST-mode adapter (D80): off unless switched on, and a live key is refused whatever the switch says.
  RAZORPAY_ENABLED: z.enum(['true', 'false']).default('false'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  WEBHOOK_SECRET_RAZORPAY: z.string().optional(),
  WEBHOOK_SECRET_RAZORPAY_PREVIOUS: z.string().optional(),
  JWT_SECRET: z.string().min(16).default('dev-only-secret-change-me'),
  WEBHOOK_SECRET_SWIFTPAY: z.string().default('whsec_dev_swiftpay'),
  WEBHOOK_SECRET_FLAKYPAY: z.string().default('whsec_dev_flakypay'),
  WEBHOOK_SECRET_UPISLOW: z.string().default('whsec_dev_upislow'),
  // During a rotation the gateway may still sign with the old secret: set the previous one for the overlap, then remove it.
  WEBHOOK_SECRET_SWIFTPAY_PREVIOUS: z.string().optional(),
  WEBHOOK_SECRET_FLAKYPAY_PREVIOUS: z.string().optional(),
  WEBHOOK_SECRET_UPISLOW_PREVIOUS: z.string().optional(),
  OUTBOX_BASE_DELAY_MS: z.coerce.number().int().default(5000),
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().default(6),
  ALLOW_PRIVATE_WEBHOOK_URLS: z.enum(['true', 'false']).default('true'),
  AI_URL: z.string().optional(),
  AI_INTERNAL_TOKEN: z.string().default('dev-internal-token'),
  AI_TIMEOUT_MS: z.coerce.number().int().default(2000),
  COPILOT_TIMEOUT_MS: z.coerce.number().int().default(30000),
  // Live payment status stream (F3): heartbeat so proxies keep the connection, a cap per merchant, and a maximum age after which the client
  // reconnects with a fresh token.
  SSE_HEARTBEAT_MS: z.coerce.number().int().default(15000),
  SSE_MAX_STREAMS_PER_MERCHANT: z.coerce.number().int().default(5),
  SSE_MAX_AGE_MS: z.coerce.number().int().default(600000),
  MOCKGW_URL: z.string().default('http://localhost:4000'),
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().default(5000),
  // Rate limits (D22). Tests default to "unlimited" so unrelated suites are not throttled.
  // Measurement switch for the S1 bench (D34): 'off' skips snapshot writes so their contention cost can be isolated. Leave 'on'.
  BALANCE_SNAPSHOTS: z.enum(['on', 'off']).default('on'),
  RL_LOGIN_EMAIL_IP_LIMIT: z.coerce.number().int().default(10),
  RL_LOGIN_IP_LIMIT: z.coerce.number().int().default(50),
  RL_LOGIN_WINDOW_SECONDS: z.coerce.number().int().default(900),
  RL_REGISTER_IP_LIMIT: z.coerce.number().int().default(20),
  RL_REGISTER_WINDOW_SECONDS: z.coerce.number().int().default(3600),
  // Authenticated API calls per merchant (users and API keys share one bucket), so one noisy tenant cannot starve the rest.
  RL_API_MERCHANT_LIMIT: z.coerce.number().int().default(3000),
  // Refresh and logout take only a cookie, so they are limited per IP (generous: many users can share one address).
  RL_SESSION_IP_LIMIT: z.coerce.number().int().default(600),
  // How long startup waits for Mongo before failing with a clear message.
  MONGO_SERVER_SELECTION_TIMEOUT_MS: z.coerce.number().int().default(30000),
  // Hard ceiling on one request (ms); a hung database answers 503 at this point instead of holding the socket forever.
  REQUEST_TIMEOUT_MS: z.coerce.number().int().default(30000),
  RL_API_WINDOW_SECONDS: z.coerce.number().int().default(60),
  RL_WEBHOOK_GATEWAY_LIMIT: z.coerce.number().int().default(6000),
  RL_WEBHOOK_WINDOW_SECONDS: z.coerce.number().int().default(60),
  // Browser origins allowed to call the API with credentials (comma separated, exact match); empty means none.
  // When set, GET /metrics requires `Authorization: Bearer <token>`.
  METRICS_TOKEN: z.string().optional(),
  CORS_ORIGINS: z.string().default(''),
  // Where the web app lives: the links in invitation and password-reset mail point here.
  APP_URL: z.string().url().default('http://localhost:8080'),
  // Per client address, for the public password and invite endpoints (window: RL_LOGIN_WINDOW_SECONDS).
  RL_PASSWORD_IP_LIMIT: z.coerce.number().int().default(20),
  // Console mail prints live reset and invite links to the log. Production refuses it unless this says it is a demo.
  DEMO_CONSOLE_MAIL: z.enum(['true', 'false']).default('false'),
  JSON_BODY_LIMIT: z.string().default('100kb'),
  // Express "trust proxy" setting; only enable behind a proxy that overwrites X-Forwarded-For (nginx in compose).
  TRUST_PROXY: z.string().default('false'),
  BCRYPT_COST: z.coerce.number().int().min(4).max(14).default(10),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .default(15 * 60),
  // A refresh token rotated this recently and presented again is a lost response (a navigation aborted it), not theft (D62).
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(60).default(10),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .default(7 * 24 * 3600),
});

const TEST_LIMITS = /** @type {const} */ ([
  'RL_LOGIN_EMAIL_IP_LIMIT',
  'RL_LOGIN_IP_LIMIT',
  'RL_REGISTER_IP_LIMIT',
  'RL_PASSWORD_IP_LIMIT',
  'RL_WEBHOOK_GATEWAY_LIMIT',
  'RL_API_MERCHANT_LIMIT',
  'RL_SESSION_IP_LIMIT',
]);

/** @param {z.infer<typeof schema>} config @param {Record<string, string | undefined>} env */
function applyTestDefaults(config, env) {
  for (const k of TEST_LIMITS) if (env[k] === undefined) config[k] = 1_000_000;
}

/** What the schema fills in for an empty environment: the dev defaults production must never run with. */
const DEV_DEFAULTS = /** @type {Record<string, unknown>} */ (schema.parse({}));

/** Secrets are the schema keys with a default whose name says SECRET or TOKEN, so a new one is covered automatically. */
const SECRET_KEYS = Object.keys(schema.shape).filter(
  (k) => /SECRET|TOKEN/.test(k) && !k.endsWith('_PREVIOUS') && DEV_DEFAULTS[k] !== undefined,
);

/** The schema default, or anything that reads like a placeholder (also catches the docker-compose fallbacks). */
const DEV_LOOKING = /(^|[_-])dev([_-]|$)/i;

/**
 * One message per problem, so a misconfigured deploy shows everything wrong at once.
 * @param {Record<string, unknown>} config
 * @returns {string[]}
 */
function productionProblems(config) {
  const problems = [];
  for (const key of SECRET_KEYS) {
    const value = String(config[key]);
    if (value === DEV_DEFAULTS[key] || DEV_LOOKING.test(value))
      problems.push(`${key} must be set to a real secret in production`);
    const previous = config[`${key}_PREVIOUS`];
    if (previous !== undefined && previous === config[key])
      problems.push(
        `${key}_PREVIOUS must differ from ${key} (a rotation overlap needs the old value)`,
      );
  }
  if (config.DEMO_CONSOLE_MAIL !== 'true')
    problems.push(
      'there is no mail provider, so reset and invite links would be printed to the log: set DEMO_CONSOLE_MAIL=true only for a demo (ADR D87)',
    );
  return problems;
}

/** Production refuses dev defaults. @param {z.infer<typeof schema>} config @param {Record<string, string | undefined>} env */
function hardenForProduction(config, env) {
  // Private/internal webhook targets are only convenient in dev; production blocks them unless explicitly allowed.
  if (env.ALLOW_PRIVATE_WEBHOOK_URLS === undefined) config.ALLOW_PRIVATE_WEBHOOK_URLS = 'false';
  const problems = productionProblems(config);
  if (problems.length > 0) throw new Error(`Unsafe production config:\n- ${problems.join('\n- ')}`);
}

/**
 * Razorpay settings that must stop startup: a live key anywhere, or the adapter on without what it needs. The key values are never put in
 * the message.
 * @param {z.infer<typeof schema>} config
 * @returns {string[]}
 */
function razorpayProblems(config) {
  const problems = [];
  const id = config.RAZORPAY_KEY_ID;
  if (id && !id.startsWith('rzp_test_'))
    problems.push(
      id.startsWith('rzp_live_')
        ? 'RAZORPAY_KEY_ID is a live key: this build runs Razorpay in test mode only'
        : 'RAZORPAY_KEY_ID must be a test key (rzp_test_...)',
    );
  if (config.RAZORPAY_ENABLED === 'true') {
    if (!id) problems.push('Razorpay is enabled but RAZORPAY_KEY_ID is not set');
    if (!config.RAZORPAY_KEY_SECRET)
      problems.push('Razorpay is enabled but RAZORPAY_KEY_SECRET is not set');
    if (!config.WEBHOOK_SECRET_RAZORPAY)
      problems.push('Razorpay is enabled but WEBHOOK_SECRET_RAZORPAY is not set');
  }
  return problems;
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {z.infer<typeof schema>}
 */
export function loadConfig(env = process.env) {
  const config = schema.parse(env);
  const razorpay = razorpayProblems(config);
  if (razorpay.length > 0) throw new Error(`Unsafe Razorpay config:\n- ${razorpay.join('\n- ')}`);
  if (config.NODE_ENV === 'test') applyTestDefaults(config, env);
  if (config.NODE_ENV === 'production') hardenForProduction(config, env);
  return config;
}

/** @typedef {ReturnType<typeof loadConfig>} Config */

/**
 * Every secret currently valid for a gateway, current first; empty overlap means one entry.
 * @param {Config} config
 * @param {string} gateway
 * @returns {string[] | undefined}
 */
export function webhookSecretFor(config, gateway) {
  /** @type {Record<string, Array<string | undefined>>} */
  const secrets = {
    swiftpay: [config.WEBHOOK_SECRET_SWIFTPAY, config.WEBHOOK_SECRET_SWIFTPAY_PREVIOUS],
    flakypay: [config.WEBHOOK_SECRET_FLAKYPAY, config.WEBHOOK_SECRET_FLAKYPAY_PREVIOUS],
    upislow: [config.WEBHOOK_SECRET_UPISLOW, config.WEBHOOK_SECRET_UPISLOW_PREVIOUS],
    // Only while the adapter is on: a switched-off gateway has no webhook route.
    ...(config.RAZORPAY_ENABLED === 'true' && {
      razorpay: [config.WEBHOOK_SECRET_RAZORPAY, config.WEBHOOK_SECRET_RAZORPAY_PREVIOUS],
    }),
  };
  return secrets[gateway]?.flatMap((s) => (s ? [s] : []));
}
