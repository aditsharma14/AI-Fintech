// Builds the OpenAPI 3.1 document from the route request schemas and the response schemas in schemas.js (B3).
import { z } from 'zod';
import * as s from './schemas.js';
import * as apiKeys from '../routes/apiKeys.js';
import * as auditLog from '../routes/auditLog.js';
import * as auth from '../routes/auth.js';
import * as disputes from '../routes/disputes.js';
import * as team from '../routes/team.js';
import * as ledger from '../routes/ledger.js';
import * as hooks from '../routes/merchantWebhooks.js';
import * as orders from '../routes/orders.js';
import * as payments from '../routes/payments.js';
import * as inv from '../routes/investigations.js';
import * as ev from '../routes/evidencePacks.js';
import * as copilot from '../routes/copilot.js';
import * as recon from '../routes/reconciliation.js';
import * as refunds from '../routes/refunds.js';

const idParam = (/** @type {string} */ name) => ({
  name,
  in: 'path',
  required: true,
  schema: { type: 'string', pattern: '^[0-9a-f]{24}$' },
});
/** Dates arrive as ISO strings in JSON, so `z.coerce.date()` is documented as a date-time string. */
const input = (/** @type {z.ZodType} */ schema) =>
  z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
    override: (ctx) => {
      if (ctx.zodSchema._zod.def.type === 'date') {
        ctx.jsonSchema.type = 'string';
        ctx.jsonSchema.format = 'date-time';
      }
    },
  });
const msg = (/** @type {z.ZodType} */ schema) => z.toJSONSchema(schema, { io: 'output' });

/** @param {z.ZodType} schema query object schema @returns {object[]} */
function queryParams(schema) {
  const json = /** @type {{ properties?: Record<string, object>, required?: string[] }} */ (
    input(schema)
  );
  return Object.entries(json.properties ?? {}).map(([name, sch]) => ({
    name,
    in: 'query',
    required: (json.required ?? []).includes(name),
    schema: sch,
  }));
}

/**
 * @typedef {{
 *   method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, id: string, tag: string, summary: string,
 *   permission?: string, public?: boolean, idempotency?: 'optional' | 'required',
 *   pathParams?: string[], query?: z.ZodType, body?: z.ZodType,
 *   status?: number, data: z.ZodType, list?: boolean, meta?: typeof s.pageMeta, notes?: string,
 * }} Operation
 */

/** @type {Operation[]} */
export const OPERATIONS = [
  {
    method: 'get',
    path: '/health',
    id: 'getHealth',
    tag: 'System',
    summary: 'Liveness check',
    public: true,
    data: s.health,
  },
  {
    method: 'get',
    path: '/ready',
    id: 'getReady',
    tag: 'System',
    summary: 'Readiness check (Mongo answers); 503 with Retry-After when it does not',
    public: true,
    data: s.ready,
    notes: 'Answers 503 NOT_READY when the database is unreachable.',
  },
  {
    method: 'post',
    path: '/auth/register',
    id: 'register',
    tag: 'Auth',
    summary: 'Create a merchant and its owner user',
    public: true,
    body: auth.registerSchema,
    status: 201,
    data: s.session,
    notes: 'Sets the httpOnly refresh cookie.',
  },
  {
    method: 'post',
    path: '/auth/login',
    id: 'login',
    tag: 'Auth',
    summary: 'Sign in',
    public: true,
    body: auth.loginSchema,
    data: s.session,
    notes: 'Sets the httpOnly refresh cookie. Rate limited.',
  },
  {
    method: 'post',
    path: '/auth/refresh',
    id: 'refresh',
    tag: 'Auth',
    summary: 'Rotate the refresh cookie and get a new access token',
    public: true,
    data: s.session,
    notes: 'Reusing an old refresh token revokes the whole family.',
  },
  {
    method: 'post',
    path: '/auth/logout',
    id: 'logout',
    tag: 'Auth',
    summary: 'Revoke the refresh token',
    public: true,
    data: z.object({ loggedOut: z.literal(true) }),
  },
  {
    method: 'post',
    path: '/auth/password/change',
    id: 'changePassword',
    tag: 'Auth',
    summary: 'Change your password (ends every session, starts a new one here)',
    permission: 'payments:read',
    idempotency: 'optional',
    body: auth.changeSchema,
    data: s.session,
    notes:
      'A wrong current password is 422 INVALID_CURRENT_PASSWORD. Sets the httpOnly refresh cookie.',
  },
  {
    method: 'post',
    path: '/auth/password/forgot',
    id: 'forgotPassword',
    tag: 'Auth',
    summary: 'Ask for a reset link',
    public: true,
    body: auth.forgotSchema,
    status: 202,
    data: z.object({ requested: z.literal(true) }),
    notes:
      'Known and unknown addresses get the same answer. Mail is printed to the API log; there is no mail provider.',
  },
  {
    method: 'post',
    path: '/auth/password/reset',
    id: 'resetPassword',
    tag: 'Auth',
    summary: 'Set a new password with the mailed token (single use, 30 minutes)',
    public: true,
    body: auth.resetSchema,
    data: z.object({ reset: z.literal(true) }),
    notes: 'Ends every session of the account. A bad, used or expired token is 400 RESET_INVALID.',
  },
  {
    method: 'post',
    path: '/auth/invites/lookup',
    id: 'lookupInvite',
    tag: 'Auth',
    summary: 'What an invitation token is for (the invitee sees this before choosing a password)',
    public: true,
    body: auth.inviteTokenSchema,
    data: s.inviteLookup,
    notes: 'A used, revoked, expired or unknown token all answer 400 INVITE_INVALID.',
  },
  {
    method: 'post',
    path: '/auth/invites/accept',
    id: 'acceptInvite',
    tag: 'Auth',
    summary: 'Accept an invitation by choosing a password',
    public: true,
    body: auth.acceptSchema,
    status: 201,
    data: s.session,
    notes: 'Works once. Sets the httpOnly refresh cookie.',
  },
  {
    method: 'get',
    path: '/team',
    id: 'listTeam',
    tag: 'Team',
    summary: 'Members and pending invitations',
    permission: 'team:manage',
    data: s.team,
  },
  {
    method: 'post',
    path: '/team/invites',
    id: 'createInvite',
    tag: 'Team',
    summary: 'Invite a developer or viewer',
    permission: 'team:manage',
    idempotency: 'optional',
    body: team.inviteSchema,
    status: 201,
    data: s.inviteCreated,
    notes:
      'The token is returned once and only its hash is stored. A new invitation for the same address replaces the old one. Mail is printed to the API log; there is no mail provider.',
  },
  {
    method: 'delete',
    path: '/team/invites/{id}',
    id: 'revokeInvite',
    tag: 'Team',
    summary: 'Revoke a pending invitation',
    permission: 'team:manage',
    pathParams: ['id'],
    data: z.object({ revoked: z.literal(true) }),
  },
  {
    method: 'patch',
    path: '/team/members/{id}',
    id: 'changeMemberRole',
    tag: 'Team',
    summary: 'Change a member role (ends their sessions)',
    permission: 'team:manage',
    idempotency: 'optional',
    pathParams: ['id'],
    body: team.roleSchema,
    data: s.member,
    notes: 'The last owner cannot be demoted: 409 LAST_OWNER.',
  },
  {
    method: 'delete',
    path: '/team/members/{id}',
    id: 'removeMember',
    tag: 'Team',
    summary: 'Remove a member and end their sessions',
    permission: 'team:manage',
    pathParams: ['id'],
    data: z.object({ removed: z.literal(true) }),
    notes: 'The last owner cannot be removed: 409 LAST_OWNER.',
  },
  {
    method: 'post',
    path: '/api-keys',
    id: 'createApiKey',
    tag: 'API keys',
    summary: 'Create an API key (secret shown once)',
    permission: 'apikeys:manage',
    body: apiKeys.createSchema,
    status: 201,
    data: s.apiKeyCreated,
  },
  {
    method: 'get',
    path: '/api-keys',
    id: 'listApiKeys',
    tag: 'API keys',
    summary: 'List API keys',
    permission: 'apikeys:read',
    data: z.array(s.apiKey),
  },
  {
    method: 'post',
    path: '/api-keys/{id}/rotate',
    id: 'rotateApiKey',
    tag: 'API keys',
    summary: 'Replace an API key; the old one keeps working for the overlap window',
    permission: 'apikeys:manage',
    pathParams: ['id'],
    body: apiKeys.rotateSchema,
    status: 201,
    data: s.apiKeyRotated,
    notes:
      'The new secret is shown once. overlapSeconds defaults to 24 hours, at most 7 days; 0 retires the old key immediately.',
  },
  {
    method: 'get',
    path: '/audit-log',
    id: 'listAuditLog',
    tag: 'Audit',
    summary: 'Administrative actions (who changed what, before and after)',
    permission: 'audit:read',
    query: auditLog.listSchema,
    list: true,
    data: s.auditEntry,
  },
  {
    method: 'delete',
    path: '/api-keys/{id}',
    id: 'revokeApiKey',
    tag: 'API keys',
    summary: 'Revoke an API key',
    permission: 'apikeys:manage',
    pathParams: ['id'],
    data: z.object({ revoked: z.literal(true) }),
  },
  {
    method: 'post',
    path: '/orders',
    id: 'createOrder',
    tag: 'Orders',
    summary: 'Create an order',
    permission: 'payments:create',
    idempotency: 'optional',
    body: orders.createSchema,
    status: 201,
    data: s.order,
  },
  {
    method: 'get',
    path: '/orders',
    id: 'listOrders',
    tag: 'Orders',
    summary: 'List orders',
    permission: 'payments:read',
    query: orders.listSchema,
    list: true,
    data: s.order,
  },
  {
    method: 'get',
    path: '/orders/{id}',
    id: 'getOrder',
    tag: 'Orders',
    summary: 'Get an order',
    permission: 'payments:read',
    pathParams: ['id'],
    data: s.order,
  },
  {
    method: 'post',
    path: '/orders/{id}/payments',
    id: 'createPayment',
    tag: 'Payments',
    summary: 'Start a payment on a gateway',
    permission: 'payments:create',
    idempotency: 'optional',
    pathParams: ['id'],
    body: orders.paymentSchema,
    status: 201,
    data: s.payment,
  },
  {
    method: 'get',
    path: '/payments',
    id: 'listPayments',
    tag: 'Payments',
    summary: 'List payments',
    permission: 'payments:read',
    query: payments.listSchema,
    list: true,
    data: s.payment,
  },
  {
    method: 'get',
    path: '/payments/{id}',
    id: 'getPayment',
    tag: 'Payments',
    summary: 'Get a payment with its timeline, refunds and ledger entries',
    permission: 'payments:read',
    pathParams: ['id'],
    data: s.paymentDetail,
  },
  {
    method: 'post',
    path: '/payments/{id}/refunds',
    id: 'createRefund',
    tag: 'Refunds',
    summary: 'Refund a captured payment (fully or partly)',
    permission: 'refunds:create',
    idempotency: 'required',
    pathParams: ['id'],
    body: refunds.bodySchema,
    status: 202,
    data: s.refund,
    notes: 'Accepted: the payment status changes only when the gateway confirms by webhook.',
  },
  {
    method: 'get',
    path: '/disputes',
    id: 'listDisputes',
    tag: 'Disputes',
    summary: 'List disputes (read-only) with the amount each still holds',
    permission: 'payments:read',
    query: disputes.listSchema,
    list: true,
    meta: s.pageMeta.extend({ totalHeld: s.paise }),
    data: s.dispute,
    notes: 'meta.totalHeld is the money held by all open disputes.',
  },
  {
    method: 'get',
    path: '/disputes/{id}',
    id: 'getDispute',
    tag: 'Disputes',
    summary: 'Get a dispute with its payment amounts',
    permission: 'payments:read',
    pathParams: ['id'],
    data: s.disputeDetail,
  },
  {
    method: 'get',
    path: '/ledger/balances',
    id: 'getBalances',
    tag: 'Ledger',
    summary: 'Account balances and trial balance',
    permission: 'ledger:read',
    data: s.balances,
  },
  {
    method: 'get',
    path: '/ledger/entries',
    id: 'listLedgerEntries',
    tag: 'Ledger',
    summary: 'List journal entries',
    permission: 'ledger:read',
    query: ledger.listSchema,
    list: true,
    data: s.ledgerEntry,
  },
  {
    method: 'put',
    path: '/webhook-endpoint',
    id: 'setWebhookEndpoint',
    tag: 'Webhooks',
    summary: 'Set the merchant webhook URL (optionally rotate the secret)',
    permission: 'webhooks:manage',
    body: hooks.endpointSchema,
    data: s.webhookEndpointWithSecret,
    notes: 'The secret is returned in full only when it is created or rotated.',
  },
  {
    method: 'get',
    path: '/webhook-endpoint',
    id: 'getWebhookEndpoint',
    tag: 'Webhooks',
    summary: 'Get the merchant webhook URL',
    permission: 'webhooks:read',
    data: s.webhookEndpoint,
  },
  {
    method: 'get',
    path: '/webhook-deliveries',
    id: 'listDeliveries',
    tag: 'Webhooks',
    summary: 'List outgoing webhook deliveries',
    permission: 'webhooks:read',
    query: hooks.listSchema,
    list: true,
    data: s.delivery,
  },
  {
    method: 'get',
    path: '/webhook-deliveries/{id}',
    id: 'getDelivery',
    tag: 'Webhooks',
    summary: 'Get a delivery with its attempt log',
    permission: 'webhooks:read',
    pathParams: ['id'],
    data: s.deliveryDetail,
  },
  {
    method: 'post',
    path: '/webhook-deliveries/{id}/redeliver',
    id: 'redeliver',
    tag: 'Webhooks',
    summary: 'Queue a dead delivery again',
    permission: 'webhooks:manage',
    pathParams: ['id'],
    data: s.deliveryDetail,
  },
  {
    method: 'get',
    path: '/reconciliation/exceptions',
    id: 'listReconExceptions',
    tag: 'Reconciliation',
    summary: 'List reconciliation exceptions',
    permission: 'ledger:read',
    query: recon.listSchema,
    data: z.array(s.reconException),
  },
  {
    method: 'post',
    path: '/reconciliation/exceptions/{id}/resolve',
    id: 'resolveReconException',
    tag: 'Reconciliation',
    summary: 'Resolve an exception with a note',
    permission: 'refunds:create',
    pathParams: ['id'],
    body: recon.resolveSchema,
    data: s.reconException,
  },
  {
    method: 'get',
    path: '/investigations',
    id: 'listInvestigations',
    tag: 'Investigations',
    summary: 'List agent investigations and their proposed actions',
    permission: 'ledger:read',
    data: z.array(s.investigation),
  },
  {
    method: 'post',
    path: '/investigations',
    id: 'createInvestigation',
    tag: 'Investigations',
    summary: 'Investigate a stuck payment or refund (read-only; the result is a proposal)',
    permission: 'ledger:read',
    body: inv.createSchema,
    status: 201,
    data: s.investigation,
  },
  {
    method: 'post',
    path: '/investigations/{id}/decision',
    id: 'decideInvestigation',
    tag: 'Investigations',
    summary: 'Approve or reject the proposed action (records the decision; executes nothing)',
    permission: 'refunds:create',
    pathParams: ['id'],
    body: inv.decisionSchema,
    data: s.investigation,
  },
  {
    method: 'post',
    path: '/evidence-packs',
    id: 'createEvidencePack',
    tag: 'Evidence packs',
    summary:
      'Draft cited chargeback evidence for a payment (claims citing unknown ids are dropped)',
    permission: 'refunds:create',
    body: ev.createSchema,
    status: 201,
    data: s.evidencePack,
  },
  {
    method: 'get',
    path: '/evidence-packs/{id}',
    id: 'getEvidencePack',
    tag: 'Evidence packs',
    summary: 'Fetch an evidence pack',
    permission: 'ledger:read',
    pathParams: ['id'],
    data: s.evidencePack,
  },
  {
    method: 'patch',
    path: '/evidence-packs/{id}',
    id: 'editEvidencePack',
    tag: 'Evidence packs',
    summary: 'Replace the claims of a draft pack; every claim must cite facts of the pack',
    permission: 'refunds:create',
    pathParams: ['id'],
    body: ev.editSchema,
    data: s.evidencePack,
  },
  {
    method: 'post',
    path: '/evidence-packs/{id}/export',
    id: 'exportEvidencePack',
    tag: 'Evidence packs',
    summary: 'Freeze the pack and return it as markdown with the cited facts',
    permission: 'refunds:create',
    pathParams: ['id'],
    data: s.evidencePackExport,
  },
  {
    method: 'post',
    path: '/copilot/ask',
    id: 'askCopilot',
    tag: 'Copilot',
    summary: 'Ask the Ops Copilot a question about the runbooks and docs',
    permission: 'ledger:read',
    body: copilot.askSchema,
    data: s.copilotAnswer,
  },
  {
    method: 'post',
    path: '/webhooks/{gateway}',
    id: 'receiveGatewayWebhook',
    tag: 'Gateway webhooks',
    summary: 'Receive a signed gateway event (raw body)',
    public: true,
    data: s.webhookReceipt,
    notes:
      'Authenticated by the HMAC signature header, not a bearer token. Duplicates answer 200 so the gateway stops retrying.',
  },
];

/** @param {Operation} op @returns {object[]} unique by name and location */
function operationParameters(op) {
  /** @type {object[]} */
  const parameters = (op.pathParams ?? []).map((n) => idParam(n));
  if (op.path.includes('{gateway}'))
    parameters.push({ name: 'gateway', in: 'path', required: true, schema: { type: 'string' } });
  if (op.query) parameters.push(...queryParams(op.query));
  if (op.idempotency) {
    parameters.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: op.idempotency === 'required',
      schema: { type: 'string' },
    });
  }
  const id = (/** @type {object} */ p) => {
    const { name, in: where } = /** @type {{ name: string, in: string }} */ (p);
    return `${where}:${name}`;
  };
  return parameters.filter((p, i, all) => all.findIndex((q) => id(q) === id(p)) === i);
}

/** @param {Operation} op */
function operationDescription(op) {
  if (!op.notes && !op.permission) return {};
  const permission = op.permission ? `Requires permission \`${op.permission}\`.` : '';
  return { description: [op.notes, permission].filter(Boolean).join(' ') };
}

/** @param {Operation} op */
function buildOperation(op) {
  const envelope = s.okEnvelope(
    op.list ? z.array(op.data) : op.data,
    op.list ? (op.meta ?? s.pageMeta) : undefined,
  );
  const error = {
    description: 'Error',
    content: { 'application/json': { schema: msg(s.errorEnvelope) } },
  };
  return {
    operationId: op.id,
    tags: [op.tag],
    summary: op.summary,
    ...operationDescription(op),
    ...(op.public ? { security: [] } : {}),
    parameters: operationParameters(op),
    ...(op.body
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: input(op.body) } },
          },
        }
      : {}),
    responses: {
      [String(op.status ?? 200)]: {
        description: 'Success',
        content: { 'application/json': { schema: msg(envelope) } },
      },
      default: error,
    },
  };
}

/** The complete OpenAPI 3.1 document. */
export function buildSpec() {
  /** @type {Record<string, Record<string, object>>} */
  const paths = {};
  for (const op of OPERATIONS) (paths[op.path] ??= {})[op.method] = buildOperation(op);
  return {
    openapi: '3.1.0',
    info: {
      title: 'AEGIS Lite API',
      version: '1.0.0',
      description:
        'Payment orchestration API. All money is integer paise. Every response uses one envelope: success, data, error, meta.',
    },
    servers: [{ url: '/api/v1' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'A merchant access token or an API key.',
        },
      },
    },
    paths,
  };
}
