// A worker process for the concurrency proof (S6): connects to the shared database, waits for "go" on stdin, runs its
// operations all at once and prints the history (what it asked, when, what came back) as one JSON line.
import { performance } from 'node:perf_hooks';
import { connectDb, disconnectDb } from '../../src/db/connect.js';
import { loadConfig } from '../../src/config.js';
import { SIGNATURE_HEADER as _unused, signHeader } from '../../src/lib/webhookSignature.js';
import { receive } from '../../src/services/webhookService.js';
import * as refundService from '../../src/services/refundService.js';

void _unused;
const job = JSON.parse(process.env.JOB ?? '{}');
const config = loadConfig({ NODE_ENV: 'test', BCRYPT_COST: '4' });
const now = () => performance.timeOrigin + performance.now();

/** @param {any} op */
async function perform(op) {
  if (op.kind === 'event') {
    const raw = JSON.stringify(op.body);
    await receive(config, 'swiftpay', raw, signHeader('whsec_dev_swiftpay', raw));
    return 'accepted';
  }
  try {
    await refundService.reserveRefund(op.merchantId, op.paymentId, op.amount, 'proof');
    return 'ok';
  } catch (e) {
    return `error:${/** @type {any} */ (e).status ?? 'x'}`;
  }
}

await connectDb(job.url, job.dbName);
process.stdout.write('ready\n');
await new Promise((resolve) => process.stdin.once('data', resolve));
/** @param {any} op */
async function timed(op) {
  const start = now();
  const result = await perform(op);
  return { ...op, body: undefined, start, end: now(), result, proc: job.proc };
}
// Wave 0 starts on "go"; wave 1 starts as soon as this process finishes wave 0, so the two processes drift against each other.
const history = [];
for (const wave of [0, 1])
  history.push(
    ...(await Promise.all(job.ops.filter((/** @type {any} */ o) => o.wave === wave).map(timed))),
  );
process.stdout.write(`${JSON.stringify(history)}\n`);
await disconnectDb();
process.exit(0);
