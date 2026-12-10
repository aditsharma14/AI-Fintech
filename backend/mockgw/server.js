// Mock gateway process entry point; configured entirely by environment variables.
import { createMockGateways } from './app.js';
import { PERSONALITIES } from './personalities.js';

const port = Number(process.env.PORT ?? 4000);
// Webhook secrets must match the API's; the whsec_dev_ defaults are for local dev only.
const secrets = Object.fromEntries(
  Object.keys(PERSONALITIES).map((g) => [
    g,
    process.env[`WEBHOOK_SECRET_${g.toUpperCase()}`] ?? `whsec_dev_${g}`,
  ]),
);
const { app } = createMockGateways({
  secrets,
  apiUrl: process.env.API_URL ?? 'http://localhost:3000',
  publicUrl: process.env.PUBLIC_URL ?? `http://localhost:${port}`,
  chaos: process.env.CHAOS === 'true',
  healthy: process.env.MOCKGW_HEALTHY === 'true',
});
app.listen(port, () =>
  console.log(`mockgw listening on ${port}${process.env.CHAOS === 'true' ? ' (CHAOS)' : ''}`),
);
