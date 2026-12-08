// Process entry point: starts the HTTP server.
import { createApp } from './app.js';
import { logger } from './lib/logger.js';

const port = Number(process.env.PORT ?? 3000);
createApp().listen(port, () => logger.info({ port }, 'api listening'));
