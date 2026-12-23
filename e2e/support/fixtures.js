// Test fixtures that the product deliberately has no UI or API for (inviting a viewer, forcing a reconciliation
// exception, dead-lettering a delivery): written straight into MongoDB through the compose stack with the root user.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/** Runs a mongosh script against the aegis database and returns its stdout. @param {string} script */
function mongosh(script) {
  const password = process.env.MONGO_ROOT_PASSWORD ?? 'dev-root-password';
  return execFileSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'mongo',
      'mongosh',
      '--quiet',
      '-u',
      'root',
      '-p',
      password,
      '--authenticationDatabase',
      'admin',
      'aegis',
      '--eval',
      script,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
}

/** Moves an already registered user into another user's merchant as a viewer. @param {string} ownerEmail @param {string} viewerEmail */
export function makeViewer(ownerEmail, viewerEmail) {
  mongosh(`
    const owner = db.users.findOne({ email: ${JSON.stringify(ownerEmail)} });
    if (!owner) throw new Error('owner not found');
    const r = db.users.updateOne({ email: ${JSON.stringify(viewerEmail)} }, { $set: { role: 'viewer', merchantId: owner.merchantId } });
    if (r.matchedCount !== 1) throw new Error('viewer not found');
  `);
}

/** An open reconciliation exception for the owner's merchant. @param {string} ownerEmail @param {string} reference */
export function seedException(ownerEmail, reference) {
  mongosh(`
    const owner = db.users.findOne({ email: ${JSON.stringify(ownerEmail)} });
    const now = new Date();
    db.reconexceptions.insertOne({ merchantId: owner.merchantId, gateway: 'swiftpay', date: now.toISOString().slice(0, 10),
      reason: 'amount_mismatch', reference: ${JSON.stringify(reference)}, expected: 49900, actual: 49000, status: 'open',
      createdAt: now, updatedAt: now });
  `);
}

/** A dead-lettered webhook event for the owner's merchant. @param {string} ownerEmail */
export function seedDeadDelivery(ownerEmail) {
  mongosh(`
    const owner = db.users.findOne({ email: ${JSON.stringify(ownerEmail)} });
    const now = new Date();
    db.outboxevents.insertOne({ merchantId: owner.merchantId, type: 'payment.captured', aggregateId: 'e2e-dead',
      payload: { id: 'e2e-dead' }, status: 'dead', attempts: 8, lastError: 'HTTP 500', nextAttemptAt: now,
      createdAt: now, updatedAt: now });
  `);
}

/** A captured payment, as the owner's merchant would see it. @param {string} ownerEmail @returns {string} its id */
export function seedCapturedPayment(ownerEmail) {
  const out = mongosh(`
    const owner = db.users.findOne({ email: ${JSON.stringify(ownerEmail)} });
    const now = new Date();
    const r = db.payments.insertOne({ merchantId: owner.merchantId, orderId: new ObjectId(), gateway: 'swiftpay', amount: 49900,
      refundedAmount: 0, refundPending: 0, currency: 'INR', status: 'captured', version: 1, riskPending: false,
      createdAt: now, updatedAt: now });
    print('ID=' + r.insertedId.toString());
  `);
  const id = /ID=([0-9a-f]{24})/.exec(out)?.[1];
  if (!id) throw new Error(`no payment id in: ${out}`);
  return id;
}

/** An open dispute on a payment (the product has no way to open one: disputes come from the gateway). @param {string} ownerEmail @param {string} paymentId @param {number} amount */
export function seedDispute(ownerEmail, paymentId, amount) {
  mongosh(`
    const owner = db.users.findOne({ email: ${JSON.stringify(ownerEmail)} });
    const now = new Date();
    db.disputes.insertOne({ merchantId: owner.merchantId, paymentId: new ObjectId(${JSON.stringify(paymentId)}), gateway: 'swiftpay',
      gatewayDisputeId: 'dp_e2e_' + Date.now(), amount: ${amount}, status: 'opened', overcommitted: false, createdAt: now, updatedAt: now });
    db.payments.updateOne({ _id: new ObjectId(${JSON.stringify(paymentId)}) }, { $set: { disputedAmount: ${amount} } });
  `);
}

/** The most recent link in console mail sent to this address: the API prints it, there is no mail provider. @param {string} to @param {string} path e.g. "reset-password" */
export function mailedLink(to, path) {
  const logs = execFileSync(
    'docker',
    ['compose', 'logs', '--no-log-prefix', '--since', '10m', 'api'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const re = new RegExp(`https?://[^\\s"\\\\]*/${path}\\?token=[A-Za-z0-9_-]+`, 'g');
  const mine = logs.split('\n').filter((l) => l.includes(to));
  const found = mine.flatMap((l) => l.match(re) ?? []);
  const link = found.at(-1);
  if (!link) throw new Error(`no ${path} link mailed to ${to} in the api log`);
  return link;
}

/** A pending payment held for a capture mismatch, with its open exception (what the gateway event handler leaves behind). @param {string} ownerEmail @returns {string} the payment id */
export function seedHeldCapture(ownerEmail) {
  const out = mongosh(`
    const owner = db.users.findOne({ email: ${JSON.stringify(ownerEmail)} });
    const now = new Date();
    const r = db.payments.insertOne({ merchantId: owner.merchantId, orderId: new ObjectId(), gateway: 'swiftpay', amount: 49900,
      refundedAmount: 0, refundPending: 0, currency: 'INR', status: 'pending', version: 1, riskPending: false,
      captureHold: { reason: 'capture_mismatch', at: now }, createdAt: now, updatedAt: now });
    db.reconexceptions.insertOne({ merchantId: owner.merchantId, gateway: 'swiftpay', date: now.toISOString().slice(0, 10),
      reason: 'capture_mismatch', reference: r.insertedId.toString(), expected: 49900, actual: 40000, status: 'open',
      createdAt: now, updatedAt: now });
    print('ID=' + r.insertedId.toString());
  `);
  const id = /ID=([0-9a-f]{24})/.exec(out)?.[1];
  if (!id) throw new Error(`no payment id in: ${out}`);
  return id;
}
