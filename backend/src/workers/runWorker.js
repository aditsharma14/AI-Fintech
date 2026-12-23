// Worker process: runs the payment poller and the deferred-webhook retrier on timers.
import { writeFile } from 'node:fs/promises';
import { foldDeltas } from '../services/balanceCheckpoint.js';
import { loadConfig } from '../config.js';
import { setSnapshotsEnabled } from '../repositories/ledgerRepo.js';
import { connectDb } from '../db/connect.js';
import { syncCommands } from '../services/gatewayCommands.js';
import { createGatewayClient } from '../lib/gatewayClient.js';
import { safeFetch } from '../lib/ssrf.js';
import { newTraceId, runWithTrace } from '../lib/trace.js';
import { logger } from '../lib/logger.js';
import { pollPendingPayments } from './paymentPoller.js';
import { createReconClient } from '../lib/reconClient.js';
import { GATEWAYS } from '../lib/gateways.js';
import { reconcile } from '../services/reconciliationService.js';
import { scorePayments } from './riskScorer.js';
import { createAiClient } from '../lib/aiClient.js';
import { resolveCreatedPayments } from './paymentSweeper.js';
import { resolveRefunds } from './refundResolver.js';
import { dispatchOutbox } from './outboxDispatcher.js';
import { configureSecrets } from '../lib/secretBox.js';
import { createScheduler } from './scheduler.js';
import { disconnectDb } from '../db/connect.js';
import { retryDueEvents } from '../services/webhookService.js';

const config = loadConfig();
setSnapshotsEnabled(config.BALANCE_SNAPSHOTS === 'on');
configureSecrets(config);
await connectDb(config.MONGO_URL, undefined, {
  serverSelectionTimeoutMS: config.MONGO_SERVER_SELECTION_TIMEOUT_MS,
});
const gatewayClient = createGatewayClient(config);
const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE ?? '/tmp/worker-heartbeat';

const scheduler = createScheduler({
  // One trace per job run, so its logs correlate.
  wrap: (job) => runWithTrace(newTraceId(), job),
  onError: (name, err) =>
    logger.error(
      { name, err: { message: err instanceof Error ? err.message : 'unknown' } },
      'job failed',
    ),
  // Compose's healthcheck reads this file's mtime; it stops advancing if the process or its DB connection stalls.
  onTick: () => writeFile(HEARTBEAT_FILE, String(Date.now())),
});
const every = scheduler.every;

every('payment-poller', () => pollPendingPayments({ gatewayClient }), 30_000);
every(
  'outbox',
  () =>
    dispatchOutbox({
      // Public-only connections unless the deployment explicitly allows private targets (dev/compose).
      fetchImpl: config.ALLOW_PRIVATE_WEBHOOK_URLS === 'true' ? fetch : safeFetch,
      baseDelayMs: config.OUTBOX_BASE_DELAY_MS,
      maxAttempts: config.OUTBOX_MAX_ATTEMPTS,
    }),
  2_000,
);
const aiClient = createAiClient(config);
const reconSource = createReconClient(config);
// Hourly and idempotent: yesterday's captures are in today's (UTC) settlement file.
every(
  'reconciliation',
  async () => {
    const date = new Date().toISOString().slice(0, 10);
    return Promise.all(
      // Razorpay has no settlement-file source here (documented limitation), so only the mock gateways are reconciled.
      GATEWAYS.filter((g) => g !== 'razorpay').map((gateway) =>
        reconcile({ source: reconSource, gateway, date }),
      ),
    );
  },
  3_600_000,
);
every('balance-checkpoint', () => foldDeltas(), 1_000);
every('risk-scoring', () => scorePayments({ aiClient }), 2_000);
every('payment-sweeper', () => resolveCreatedPayments({ gatewayClient }), 15_000);
every('refund-resolver', () => resolveRefunds({ gatewayClient }), 15_000);
every('gateway-commands', () => syncCommands(), 15_000);
every('webhook-retry', () => retryDueEvents(), 10_000);
logger.info('worker started');

// SIGTERM from the orchestrator: stop starting jobs, let the running ones finish, then close Mongo.
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'worker stopping');
    const { drained } = await scheduler.stop(10_000);
    await disconnectDb().catch(() => {});
    logger.info({ drained }, 'worker stopped');
    process.exit(drained ? 0 : 1);
  });
}
