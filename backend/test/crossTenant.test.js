// Cross-tenant: merchant B, with every permission, touches every :id route using merchant A's real ids. Always 404, and A's data is unchanged.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { listRoutes } from './helpers/routeWalker.js';
import { createApp } from '../src/app.js';
import { Order } from '../src/models/order.js';
import { Payment } from '../src/models/payment.js';
import { ApiKey } from '../src/models/apiKey.js';
import { WebhookDelivery } from '../src/models/webhookDelivery.js';
import { ReconException } from '../src/models/reconException.js';
import { Investigation } from '../src/models/investigation.js';
import { EvidencePack } from '../src/models/evidencePack.js';
import { JournalEntry } from '../src/models/journalEntry.js';
import { Dispute } from '../src/models/dispute.js';
import { Invite } from '../src/models/invite.js';
import { User } from '../src/models/user.js';
import { pendingPayment } from './helpers/webhooks.js';

/** @type {import('express').Express} */
let app;
/** @type {Record<string, { id: string, snapshot: () => Promise<string> }>} */
const a = {};
/** @type {string} */
let bToken;
/** @type {string} */
let aMerchant;

/** @param {{ findById: (id: string) => { lean: () => Promise<unknown> } }} model @param {string} id */
const snap = (model, id) => async () => JSON.stringify(await model.findById(id).lean());

beforeAll(async () => {
  ({ app } = await startTestApp());
  const A = await registerMerchant(app);
  bToken = (await registerMerchant(app)).token;
  aMerchant = A.merchantId;
  const payment = await pendingPayment(app, A.token, 5000);
  const key = await request(app)
    .post('/api/v1/api-keys')
    .set('Authorization', `Bearer ${A.token}`)
    .send({ name: 'a-key' });
  const oid = () => new mongoose.Types.ObjectId();
  const delivery = await WebhookDelivery.create({
    merchantId: A.merchantId,
    outboxEventId: oid(),
    attempt: 1,
    url: 'https://example.com/h',
    ok: true,
  });
  const exception = await ReconException.create({
    merchantId: A.merchantId,
    gateway: 'swiftpay',
    date: '2026-01-01',
    reason: 'amount_mismatch',
    reference: 'r1',
  });
  const investigation = await Investigation.create({
    merchantId: A.merchantId,
    subjectType: 'payment',
    subjectId: payment.id,
    paymentId: payment.id,
    rootCause: 'x',
    summary: 'x',
    proposal: { action: 'none', targetId: '', reason: '' },
    steps: 1,
    status: 'proposed',
  });
  const pack = await EvidencePack.create({
    merchantId: A.merchantId,
    paymentId: payment.id,
    reason: 'general',
  });
  const dispute = await Dispute.create({
    merchantId: A.merchantId,
    paymentId: payment.id,
    gateway: 'swiftpay',
    gatewayDisputeId: 'dp_ct_1',
    amount: 100,
  });
  const member = await User.create({
    merchantId: A.merchantId,
    email: 'ct-member@example.com',
    passwordHash: 'x',
    role: 'viewer',
  });
  const invite = await Invite.create({
    merchantId: A.merchantId,
    email: 'ct-invitee@example.com',
    role: 'viewer',
    tokenHash: 'ct-hash',
    expiresAt: new Date(Date.now() + 1e6),
    invitedBy: A.merchantId,
  });
  /** @type {Array<[string, string, { findById: any }]>} */
  const entries = [
    ['order', payment.orderId, Order],
    ['payment', payment.id, Payment],
    ['apikey', key.body.data.id, ApiKey],
    ['delivery', String(delivery._id), WebhookDelivery],
    ['exception', String(exception._id), ReconException],
    ['investigation', String(investigation._id), Investigation],
    ['pack', String(pack._id), EvidencePack],
    ['dispute', String(dispute._id), Dispute],
    ['member', String(member._id), User],
    ['invite', String(invite._id), Invite],
  ];
  for (const [name, id, model] of entries) a[name] = { id, snapshot: snap(model, id) };
});
afterAll(stopTestApp);

/** Which of A's resources a route's :id names. @param {string} path */
const kind = (path) =>
  path.startsWith('/api/v1/team/invites')
    ? 'invite'
    : path.startsWith('/api/v1/team')
      ? 'member'
      : path.startsWith('/api/v1/disputes')
        ? 'dispute'
        : path.startsWith('/api/v1/orders')
          ? 'order'
          : path.startsWith('/api/v1/payments')
            ? 'payment'
            : path.startsWith('/api/v1/api-keys')
              ? 'apikey'
              : path.startsWith('/api/v1/webhook-deliveries')
                ? 'delivery'
                : path.startsWith('/api/v1/reconciliation')
                  ? 'exception'
                  : path.startsWith('/api/v1/investigations')
                    ? 'investigation'
                    : 'pack';

/** A valid body per route, so a 404 comes from tenancy and not from validation. @type {Record<string, object>} */
const BODIES = {
  'POST /api/v1/orders/:id/payments': { gateway: 'swiftpay' },
  'POST /api/v1/payments/:id/refunds': { amount: 100 },
  'POST /api/v1/api-keys/:id/rotate': {},
  'POST /api/v1/reconciliation/exceptions/:id/resolve': { note: 'x' },
  'POST /api/v1/investigations/:id/decision': { decision: 'approved' },
  'PATCH /api/v1/evidence-packs/:id': { claims: [] },
  'PATCH /api/v1/team/members/:id': { role: 'viewer' },
};

const routes = listRoutes(createApp()).filter(
  (r) => r.path.includes(':id') && r.policies.some((p) => p.kind === 'auth'),
);

describe('every :id route is closed to another tenant', () => {
  it('covers the whole set of :id routes (a new one must be added to kind())', () => {
    expect(routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'DELETE /api/v1/api-keys/:id',
      'DELETE /api/v1/team/invites/:id',
      'DELETE /api/v1/team/members/:id',
      'GET /api/v1/disputes/:id',
      'GET /api/v1/evidence-packs/:id',
      'GET /api/v1/orders/:id',
      'GET /api/v1/payments/:id',
      'GET /api/v1/webhook-deliveries/:id',
      'PATCH /api/v1/evidence-packs/:id',
      'PATCH /api/v1/team/members/:id',
      'POST /api/v1/api-keys/:id/rotate',
      'POST /api/v1/evidence-packs/:id/export',
      'POST /api/v1/investigations/:id/decision',
      'POST /api/v1/orders/:id/payments',
      'POST /api/v1/payments/:id/refunds',
      'POST /api/v1/reconciliation/exceptions/:id/resolve',
      'POST /api/v1/webhook-deliveries/:id/redeliver',
    ]);
  });
  it.each(routes.map((r) => [`${r.method} ${r.path}`, r]))('%s', async (_n, r) => {
    const route = /** @type {(typeof routes)[number]} */ (r);
    const target = a[kind(route.path)];
    const before = await target.snapshot();
    const entriesBefore = await JournalEntry.countDocuments({ merchantId: aMerchant });
    const http = /** @type {any} */ (request(app));
    const call = http[route.method.toLowerCase()](route.path.replace(':id', target.id))
      .set('Authorization', `Bearer ${bToken}`)
      .set('Idempotency-Key', `ct-${Math.random()}`);
    const res = await call.send(BODIES[`${route.method} ${route.path}`] ?? undefined);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(await target.snapshot()).toBe(before); // A's resource is untouched
    expect(await JournalEntry.countDocuments({ merchantId: aMerchant })).toBe(entriesBefore);
  });
});

describe('another tenant cannot name our resources in a body or query either', () => {
  it("investigation and evidence pack creation with A's payment id from B is 404", async () => {
    for (const [url, body] of /** @type {const} */ ([
      ['/api/v1/investigations', { subjectType: 'payment', subjectId: a.payment.id }],
      ['/api/v1/evidence-packs', { paymentId: a.payment.id }],
    ])) {
      const res = await request(app).post(url).set('Authorization', `Bearer ${bToken}`).send(body);
      expect(res.status, url).toBe(404);
    }
    const list = await request(app)
      .get(`/api/v1/payments?orderId=${a.order.id}`)
      .set('Authorization', `Bearer ${bToken}`);
    expect(list.body.data.items ?? list.body.data).toHaveLength(0);
  });
});
