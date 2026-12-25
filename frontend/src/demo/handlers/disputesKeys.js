// Demo handlers for disputes, API keys and webhook endpoints.
import { find, notFound, ok, page } from '../http.js';
import { withMoney, delivery, DEFAULT_SCOPES, note } from './core.js';

/** @typedef {import('./core.js').Call} Call */

/** @param {any} d */
const disputeView = ({ paymentId: _p, ...d }) => ({
  ...d,
  paymentId: _p,
  heldAmount: d.status === 'opened' ? d.amount : 0,
});

export const disputes = {
  /** @param {Call} c */
  list: ({ db, query }) => {
    const rows = db.disputes
      .filter((/** @type {any} */ d) => !query.status || d.status === query.status)
      .map(disputeView);
    const totalHeld = rows.reduce(
      (/** @type {number} */ t, /** @type {any} */ d) => t + d.heldAmount,
      0,
    );
    const limit = Math.min(Number(query.limit) || 20, 100);
    const after = query.cursor
      ? rows.findIndex((/** @type {any} */ r) => r.id === query.cursor) + 1
      : 0;
    const items = rows.slice(after, after + limit);
    return ok(items, 200, {
      nextCursor: rows.length > after + limit ? items[items.length - 1].id : null,
      limit,
      totalHeld,
    });
  },
  /** @param {Call} c */
  get: ({ db, m }) => {
    const d = find(db.disputes, m[1]);
    if (!d) return notFound('Dispute');
    const p = find(db.payments, d.paymentId);
    return ok({
      ...disputeView(d),
      payment: p && {
        id: p.id,
        status: p.status,
        currency: p.currency,
        amount: p.amount,
        refundedAmount: p.refundedAmount,
        disputedAmount: p.disputedAmount ?? 0,
        refundableAmount: withMoney(db, p).refundableAmount,
      },
    });
  },
};

export const keys = {
  /** @param {Call} c */
  list: ({ db }) => ok(db.apiKeys),
  /** @param {Call} c */
  create: ({ db, body }) => {
    const k = {
      id: db.nextId(),
      name: body.name,
      prefix: `ak_${db.nextId().slice(-6)}`,
      scopes: body.scopes ?? DEFAULT_SCOPES,
      createdAt: new Date().toISOString(),
      revoked: false,
      expiresAt: null,
    };
    db.apiKeys.unshift(k);
    note(db, 'api_key.create', k.id, { before: null, after: { name: k.name, scopes: k.scopes } });
    return ok({ ...k, secret: `${k.prefix}_demo_only_not_a_real_secret` }, 201);
  },
  /** @param {Call} c */
  rotate: ({ db, m, body }) => {
    const old = find(db.apiKeys, m[1]);
    if (!old || old.revoked) return notFound('API key');
    const overlap = body.overlapSeconds ?? 86400;
    const fresh = {
      ...old,
      id: db.nextId(),
      prefix: `ak_${db.nextId().slice(-6)}`,
      expiresAt: null,
    };
    old.expiresAt = new Date(Date.now() + overlap * 1000).toISOString();
    db.apiKeys.unshift(fresh);
    note(db, 'api_key.rotate', old.id, {
      before: { expiresAt: null },
      after: { expiresAt: old.expiresAt },
    });
    return ok(
      { ...fresh, secret: `${fresh.prefix}_demo_only_not_a_real_secret`, replaces: old.id },
      201,
    );
  },
  /** @param {Call} c */
  revoke: ({ db, m }) => {
    const k = find(db.apiKeys, m[1]);
    if (!k) return notFound('API key');
    k.revoked = true;
    note(db, 'api_key.revoke', k.id, { before: { revoked: false }, after: { revoked: true } });
    return ok({ revoked: true });
  },
};

export const webhooks = {
  /** @param {Call} c */
  endpoint: ({ db }) => ok({ url: db.endpoint.url, secretPrefix: db.endpoint.secretPrefix }),
  /** @param {Call} c */
  setEndpoint: ({ db, body }) => {
    db.endpoint.url = body.url;
    return ok({
      url: db.endpoint.url,
      secretPrefix: db.endpoint.secretPrefix,
      secret: body.rotateSecret ? 'whsec_demo_rotated_value' : null,
    });
  },
  /** @param {Call} c */
  deliveries: ({ db, query }) =>
    page(db.deliveries.map(delivery), query, (d) => !query.status || d.status === query.status),
  /** @param {Call} c */
  delivery: ({ db, m }) => {
    const d = find(db.deliveries, m[1]);
    return d ? ok(d) : notFound('Delivery');
  },
  /** @param {Call} c */
  redeliver: ({ db, m }) => {
    const d = find(db.deliveries, m[1]);
    if (!d) return notFound('Delivery');
    d.status = 'pending';
    d.nextAttemptAt = new Date(Date.now() + 5000).toISOString();
    return ok(d);
  },
};
