// Mock gateway process entry point; configured entirely by environment variables.
import { createMockGateways } from './app.js';

const port = Number(process.env.PORT ?? 4000);
const { app } = createMockGateways({
  apiUrl: process.env.API_URL ?? 'http://localhost:3000',
  publicUrl: process.env.PUBLIC_URL ?? `http://localhost:${port}`,
  chaos: process.env.CHAOS === 'true',
});
app.listen(port, () =>
  console.log(`mockgw listening on ${port}${process.env.CHAOS === 'true' ? ' (CHAOS)' : ''}`),
);
