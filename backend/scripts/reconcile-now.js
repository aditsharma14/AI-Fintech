// Runs one reconciliation pass for today's settlement file against the mock gateway and prints open exceptions as JSON (chaos CI job).
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { RECONCILED_GATEWAYS } from '../src/lib/gateways.js';
import { createReconClient } from '../src/lib/reconClient.js';
import { reconcile } from '../src/services/reconciliationService.js';
import { ReconException } from '../src/models/reconException.js';

const config = loadConfig();
await mongoose.connect(config.MONGO_URL);
const source = createReconClient(config);
const date = new Date().toISOString().slice(0, 10);
const results = [];
for (const gateway of RECONCILED_GATEWAYS)
  results.push({ gateway, ...(await reconcile({ source, gateway, date })) });
const open = await ReconException.find({ status: 'open' }).lean();
console.log(
  JSON.stringify({
    date,
    results,
    open: open.map((e) => ({ reason: e.reason, reference: e.reference ?? null })),
  }),
);
await mongoose.disconnect();
