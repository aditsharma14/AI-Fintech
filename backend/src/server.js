// Process entry point: connects to Mongo, then starts the HTTP server.
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { setSnapshotsEnabled } from './repositories/ledgerRepo.js';
import { connectDb } from './db/connect.js';
import { logger } from './lib/logger.js';

const config = loadConfig();
setSnapshotsEnabled(config.BALANCE_SNAPSHOTS === 'on');
await connectDb(config.MONGO_URL);
createApp(config).listen(config.PORT, () => logger.info({ port: config.PORT }, 'api listening'));
