// Nightly job: recompute balances from the journal and exit non-zero if anything is inconsistent.
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { checkInvariants } from '../src/services/ledgerInvariants.js';

await mongoose.connect(loadConfig().MONGO_URL);
const problems = await checkInvariants();
await mongoose.disconnect();
if (problems.length > 0) {
  for (const p of problems) console.error(`INVARIANT VIOLATION: ${p}`);
  process.exit(1);
}
console.log('ledger invariants OK');
