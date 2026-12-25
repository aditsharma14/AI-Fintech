// Demo API (F6): an in-memory stand-in for /api/v1 that answers with the same envelopes as the real one. Pure (no MSW, no DOM), so it can
// be tested and checked against the OpenAPI spec.
import { createSeed } from './seed.js';
import * as h from './handlers.js';
import { fail, ok } from './http.js';

/**
 * Canned Copilot answers: real chunk ids from docs/, matched by keywords. The live service retrieves; the demo cannot run a model in the
 * browser.
 */
const FAQ = [
  {
    words: ['stuck', 'refund'],
    id: 'runbook#stuck-refunds',
    text: 'A stuck refund means the gateway call was not confirmed; the refund resolver asks the gateway by reference and settles or releases the reservation.',
  },
  {
    words: ['dead', 'outbox', 'delivery', 'endpoint'],
    id: 'runbook#outbox-dead-letters',
    text: 'A dead delivery failed every attempt; fix the merchant endpoint, then redeliver from the Webhooks page.',
  },
  {
    words: ['reconciliation', 'exception', 'mismatch'],
    id: 'runbook#recon-exceptions',
    text: 'Each reconciliation exception names the reference and the reason; check the settlement row against the ledger before resolving it.',
  },
  {
    words: ['bcrypt', 'bcryptjs'],
    id: 'decisions#d5',
    text: 'bcryptjs is pure JavaScript, so there is no native build step in the image or in CI.',
  },
  {
    words: ['refunded', 'transition', 'state'],
    id: 'state-machine#payment-state-machine',
    text: 'Only captured and partially_refunded payments can move to a refunded state; failed, expired and refunded are terminal.',
  },
];
const IDK = "I don't know: the runbooks and docs I can search do not answer that.";

/** @param {import('./handlers.js').Call} c */
const copilot = ({ body }) => {
  const q = String(body.question ?? '').toLowerCase();
  const hit = FAQ.find((f) => f.words.some((w) => q.includes(w)));
  return ok({
    answerable: !!hit,
    answer: hit ? hit.text : IDK,
    sentences: hit ? [{ text: hit.text, cites: [hit.id] }] : [],
    retrieved: hit ? [hit.id] : [],
    dropped: 0,
  });
};

const ID = '([0-9a-f]{24})';

/** @type {Array<[string, RegExp, (c: import('./handlers.js').Call) => { status: number, body: any }]>} */
const ROUTES = [
  ['POST', /^\/auth\/login$/, (c) => h.auth.session(c)],
  ['POST', /^\/auth\/register$/, (c) => h.auth.session(c, 201)],
  ['POST', /^\/auth\/refresh$/, (c) => h.auth.session(c)],
  ['POST', /^\/auth\/logout$/, h.auth.logout],
  ['GET', /^\/health$/, h.auth.health],
  ['GET', /^\/ready$/, h.auth.ready],
  ['GET', /^\/payments$/, h.payments.list],
  ['GET', new RegExp(`^/payments/${ID}$`), h.payments.get],
  ['POST', /^\/orders$/, h.payments.createOrder],
  ['POST', new RegExp(`^/orders/${ID}/payments$`), h.payments.pay],
  ['POST', new RegExp(`^/payments/${ID}/refunds$`), h.payments.refund],
  ['GET', /^\/disputes$/, h.disputes.list],
  ['GET', new RegExp(`^/disputes/${ID}$`), h.disputes.get],
  ['GET', /^\/orders$/, h.orders.list],
  ['GET', new RegExp(`^/orders/${ID}$`), h.orders.get],
  ['GET', /^\/team$/, h.team.list],
  ['POST', /^\/team\/invites$/, h.team.invite],
  ['DELETE', new RegExp(`^/team/invites/${ID}$`), h.team.revokeInvite],
  ['PATCH', new RegExp(`^/team/members/${ID}$`), h.team.setRole],
  ['DELETE', new RegExp(`^/team/members/${ID}$`), h.team.remove],
  ['POST', /^\/auth\/invites\/lookup$/, h.access.lookup],
  ['POST', /^\/auth\/invites\/accept$/, h.access.accept],
  ['POST', /^\/auth\/password\/change$/, h.access.change],
  ['POST', /^\/auth\/password\/forgot$/, h.access.forgot],
  ['POST', /^\/auth\/password\/reset$/, h.access.reset],
  ['GET', /^\/ledger\/balances$/, h.ledger.balances],
  ['GET', /^\/ledger\/entries$/, h.ledger.entries],
  ['GET', /^\/api-keys$/, h.keys.list],
  ['POST', /^\/api-keys$/, h.keys.create],
  ['POST', new RegExp(`^/api-keys/${ID}/rotate$`), h.keys.rotate],
  ['DELETE', new RegExp(`^/api-keys/${ID}$`), h.keys.revoke],
  ['GET', /^\/audit-log$/, h.audit.list],
  ['GET', /^\/webhook-endpoint$/, h.webhooks.endpoint],
  ['PUT', /^\/webhook-endpoint$/, h.webhooks.setEndpoint],
  ['GET', /^\/webhook-deliveries$/, h.webhooks.deliveries],
  ['GET', new RegExp(`^/webhook-deliveries/${ID}$`), h.webhooks.delivery],
  ['POST', new RegExp(`^/webhook-deliveries/${ID}/redeliver$`), h.webhooks.redeliver],
  ['GET', /^\/reconciliation\/exceptions$/, h.recon.list],
  ['POST', new RegExp(`^/reconciliation/exceptions/${ID}/resolve$`), h.recon.resolve],
  ['GET', /^\/investigations$/, h.investigations.list],
  ['POST', /^\/investigations$/, h.investigations.open],
  ['POST', new RegExp(`^/investigations/${ID}/decision$`), h.investigations.decide],
  ['POST', /^\/evidence-packs$/, h.evidence.create],
  ['GET', new RegExp(`^/evidence-packs/${ID}$`), h.evidence.get],
  ['PATCH', new RegExp(`^/evidence-packs/${ID}$`), h.evidence.edit],
  ['POST', new RegExp(`^/evidence-packs/${ID}/export$`), h.evidence.export],
  ['POST', /^\/copilot\/ask$/, copilot],
];

/** @param {number} [now] */
export function createDemoApi(now = Date.now()) {
  const db = createSeed(now);
  /** @param {{ method: string, path: string, query?: Record<string,string>, body?: any }} req */
  function handle({ method, path, query = {}, body = {} }) {
    for (const [verb, pattern, run] of ROUTES) {
      const m = verb === method ? path.match(pattern) : null;
      if (m) return run({ db, m, query, body });
    }
    return fail(404, 'NOT_FOUND', 'Route not found');
  }
  return { handle, db };
}
