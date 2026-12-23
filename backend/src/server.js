// Process entry point: connects to Mongo, then starts the HTTP server.
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { setSnapshotsEnabled } from './repositories/ledgerRepo.js';
import { connectDb, disconnectDb } from './db/connect.js';
import { gracefulShutdown } from './lib/shutdown.js';
import { logger } from './lib/logger.js';

const config = loadConfig();
setSnapshotsEnabled(config.BALANCE_SNAPSHOTS === 'on');
try {
  await connectDb(config.MONGO_URL, undefined, {
    serverSelectionTimeoutMS: config.MONGO_SERVER_SELECTION_TIMEOUT_MS,
  });
} catch (err) {
  logger.fatal(
    { err: { message: err instanceof Error ? err.message : 'unknown' } },
    'startup failed',
  );
  process.exit(1);
}
if (config.RAZORPAY_ENABLED === 'true')
  logger.warn(
    'razorpay adapter ON (test mode). It has NEVER been run against Razorpay: fixtures only, see docs/razorpay.md',
  );
const server = createApp(config).listen(config.PORT, () =>
  logger.info({ port: config.PORT }, 'api listening'),
);
// SIGTERM from the orchestrator: stop accepting, let in-flight requests finish, close Mongo, exit.
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'api stopping');
    const { clean } = await gracefulShutdown({
      server,
      closers: [disconnectDb],
      timeoutMs: 10_000,
    });
    logger.info({ clean }, 'api stopped');
    process.exit(clean ? 0 : 1);
  });
}
