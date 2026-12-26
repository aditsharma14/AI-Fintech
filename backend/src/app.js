// Express app factory; separate from server.js so tests can mount it without listening.
import express from 'express';
import cookieParser from 'cookie-parser';
import { loadConfig } from './config.js';
import { healthRouter } from './routes/health.js';
import { createAuthRouter } from './routes/auth.js';
import { createApiKeysRouter } from './routes/apiKeys.js';
import { createAuditLogRouter } from './routes/auditLog.js';
import { createOrdersRouter } from './routes/orders.js';
import { createPaymentsRouter } from './routes/payments.js';
import { createRefundsRouter } from './routes/refunds.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { createMerchantWebhooksRouter } from './routes/merchantWebhooks.js';
import { createPaymentStreamRouter } from './routes/paymentStream.js';
import { createInvestigationsRouter } from './routes/investigations.js';
import { createEvidencePacksRouter } from './routes/evidencePacks.js';
import { createCopilotRouter } from './routes/copilot.js';
import { createReconciliationRouter } from './routes/reconciliation.js';
import { createDisputesRouter } from './routes/disputes.js';
import { createTeamRouter } from './routes/team.js';
import { createLedgerRouter } from './routes/ledger.js';
import { createAiClient } from './lib/aiClient.js';
import { createDocsRouter } from './routes/docs.js';
import { createConsoleMailer } from './lib/mailer.js';
import { createGatewayClient } from './lib/gatewayClient.js';
import { webhookLimit } from './middleware/webhookLimit.js';
import { createMetricsRouter } from './routes/metrics.js';
import { observeHttp } from './lib/metrics.js';
import { tracing } from './lib/trace.js';
import { cors, securityHeaders } from './middleware/securityHeaders.js';
import { configureSecrets } from './lib/secretBox.js';
import { deadline } from './middleware/deadline.js';
import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './lib/errors.js';

/**
 * Every JSON API route.
 * @param {import('express').Express} app
 * @param {import('./config.js').Config} config
 * @param
 * {{ gatewayClient: import('./lib/gatewayClient.js').GatewayClient, aiClient: import('./lib/aiClient.js').AiClient,
 *     mailer: import('./lib/mailer.js').Mailer }}
 * deps
 */
function mountApiRoutes(app, config, deps) {
  app.use('/api/v1/auth', createAuthRouter(config, deps));
  app.use('/api/v1/api-keys', createApiKeysRouter(config));
  app.use('/api/v1/audit-log', createAuditLogRouter(config));
  app.use('/api/v1/team', createTeamRouter(config, deps));
  app.use('/api/v1/orders', createOrdersRouter(config, deps));
  app.use('/api/v1/payments/stream', createPaymentStreamRouter(config)); // before /payments so "stream" is not read as an id
  app.use('/api/v1/payments', createRefundsRouter(config, deps));
  app.use('/api/v1/payments', createPaymentsRouter(config));
  app.use('/api/v1', createMerchantWebhooksRouter(config));
  app.use('/api/v1/disputes', createDisputesRouter(config));
  app.use('/api/v1/ledger', createLedgerRouter(config));
  app.use('/api/v1/reconciliation', createReconciliationRouter(config));
  app.use('/api/v1/investigations', createInvestigationsRouter(config, deps.aiClient));
  app.use('/api/v1/evidence-packs', createEvidencePacksRouter(config, deps.aiClient));
  app.use('/api/v1/copilot', createCopilotRouter(config, deps.aiClient));
}

/**
 * Times each request and reports it when the response finishes.
 * @param {import('express').Request} req @param {import('express').Response} res @param {import('express').NextFunction} next
 */
function recordRequestMetrics(req, res, next) {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    // Route template (e.g. /api/v1/webhooks/:gateway), not the raw URL, keeps label cardinality bounded.
    const route = req.route ? `${req.baseUrl}${req.route.path}` : 'unmatched';
    observeHttp(req.method, route, res.statusCode, Number(process.hrtime.bigint() - started) / 1e9);
  });
  next();
}

/** "false" is off, a number is a hop count, anything else (a name or address list) is passed through. @param {string} value */
function trustProxySetting(value) {
  if (value === 'false') return false;
  return Number.isNaN(Number(value)) ? value : Number(value);
}

/**
 * @param {import('./config.js').Config} [config]
 * @param
 *   {{ gatewayClient?: import('./lib/gatewayClient.js').GatewayClient, aiClient?: import('./lib/aiClient.js').AiClient,
 *     mailer?: import('./lib/mailer.js').Mailer }}
 *   [overrides] tests inject fakes here
 */
export function createApp(config = loadConfig({ NODE_ENV: 'test' }), overrides = {}) {
  configureSecrets(config);
  const deps = {
    gatewayClient: overrides.gatewayClient ?? createGatewayClient(config),
    aiClient: overrides.aiClient ?? createAiClient(config),
    mailer: overrides.mailer ?? createConsoleMailer(),
  };
  const app = express();
  app.disable('x-powered-by');
  app.use(tracing());
  app.use(recordRequestMetrics);
  app.use(deadline(config));
  app.use(securityHeaders(config), cors(config));
  // Only trust X-Forwarded-For when a known proxy sets it; otherwise clients could pick their own rate-limit key.
  app.set('trust proxy', trustProxySetting(config.TRUST_PROXY));
  // Webhooks need the exact raw bytes for signature checks, so they are mounted before the JSON parser.
  app.use(
    '/api/v1/webhooks',
    webhookLimit(config),
    express.raw({ type: '*/*', limit: '256kb' }),
    createWebhooksRouter(config),
  );
  app.use(express.json({ limit: config.JSON_BODY_LIMIT }));
  app.use(cookieParser());
  app.use(createMetricsRouter(config));
  app.use('/api/v1', healthRouter);
  app.use('/api/v1', createDocsRouter());
  mountApiRoutes(app, config, deps);
  app.use((_req, _res, next) => next(notFound('Route not found')));
  app.use(errorHandler);
  return app;
}
