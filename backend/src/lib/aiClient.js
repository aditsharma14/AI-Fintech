// Client for the AI scoring service. It can only fetch a score; any failure degrades to "review", never to a block.

/**
 * @typedef {{ riskScore: number | null, decision: 'allow' | 'review' | 'block', topReasons: string[], modelVersion?: string }} RiskResult
 * @typedef
 *   {{ amount: number, currency: string, gateway: string, hourOfDay: number, attemptsLastHour: number, merchantVelocity1h?: number,
 *     tokenVelocity1h?: number, ipVelocity1h?: number, amountToMedianRatio?: number, newDevice?: boolean }}
 *   ScoreInput
 * @typedef {{ answerable: boolean, answer: string, sentences: { text: string, cites: string[] }[], retrieved: string[], dropped: number }}
 *   CopilotAnswer
 * @typedef
 *   {{ report: { rootCause: string, summary: string, evidence: string[], proposal: { action: string, targetId?: string | null,
 *     reason?: string } }, trace: Record<string, unknown>[], steps: number }}
 *   InvestigationResult
 * @typedef {{
 *   score(input: ScoreInput): Promise<RiskResult>,
 *   copilotAsk?(question: string): Promise<CopilotAnswer | null>,
 *   evidencePack?(bundle: unknown, reason: string, knownIds: Set<string>): Promise<{
 *     claims: { text: string, cites: string[] }[],
 *     facts: { id: string, kind: string, text: string }[],
 *     dropped: number
 *   } | null>,
 *   investigate?(bundle: unknown, knownIds: Set<string>): Promise<InvestigationResult | null>
 * }} AiClient
 */

import { z } from 'zod';

const ROOT_CAUSES = [
  'gateway_create_unresolved',
  'awaiting_gateway_confirmation',
  'webhook_deferred',
  'refund_outcome_unknown',
  'refund_call_incomplete',
  'merchant_endpoint_failing',
  'settlement_mismatch',
  'gateway_rejected',
  'no_fault_found',
  'inconclusive',
];
const PROPOSALS = [
  'none',
  'wait_and_recheck',
  'escalate_to_gateway',
  'retry_outbox_delivery',
  'review_recon_exception',
];
const investigationBody = z.object({
  report: z.object({
    rootCause: z.enum(ROOT_CAUSES),
    summary: z.string().max(800),
    evidence: z.array(z.string()),
    proposal: z.object({
      action: z.enum(PROPOSALS),
      targetId: z.string().nullable().optional(),
      reason: z.string().max(400).optional(),
    }),
  }),
  trace: z.array(z.record(z.string(), z.unknown())).max(20),
  steps: z.number().int().min(0).max(20),
});
import { traceHeaders } from './trace.js';

const copilotBody = z.object({
  answerable: z.boolean(),
  answer: z.string(),
  sentences: z.array(z.object({ text: z.string(), cites: z.array(z.string()) })),
  retrieved: z.array(z.string()),
});

export const IDK = "I don't know: the runbooks and docs I can search do not answer that.";

/** Used whenever scoring is impossible; payments must never stop because the AI is down. */
export const FALLBACK = /** @type {RiskResult} */ ({
  riskScore: null,
  decision: 'review',
  topReasons: ['ai_unavailable'],
});

const evidenceBody = z.object({
  claims: z
    .array(z.object({ text: z.string().min(1).max(600), cites: z.array(z.string()) }))
    .max(100),
  facts: z.array(z.object({ id: z.string(), kind: z.string(), text: z.string() })).max(300),
  dropped: z.number().int().min(0),
});

/**
 * A record id (24 hex characters) in AI-written text that was not in what we sent. It could point a person at another tenant's record, so
 * it is replaced.
 * @param {string} text
 * @param {Set<string>} [known]
 */
export const scrubIds = (text, known = new Set()) =>
  text.replace(/\b[0-9a-f]{24}\b/gi, (id) => (known.has(id) ? id : '[unknown id]'));

/** A claim may cite only ids of the bundle we sent, and must cite something. The AI's own checks are not trusted. */
function guardEvidence(
  /** @type {z.infer<typeof evidenceBody>} */ body,
  /** @type {Set<string>} */ knownIds,
) {
  const claims = body.claims.filter(
    (c) => c.cites.length > 0 && c.cites.every((i) => knownIds.has(i)),
  );
  return {
    claims: claims.map((c) => ({ ...c, text: scrubIds(c.text, knownIds) })),
    facts: body.facts.filter((f) => knownIds.has(f.id)),
    dropped: body.dropped + (body.claims.length - claims.length),
  };
}

const DROPPED_PROPOSAL = {
  action: 'none',
  targetId: null,
  reason: 'proposal dropped: it did not target something in the investigated bundle',
};

/** @param {{ action: string, targetId: string | null, reason: string }} proposal @param {Set<string>} knownIds */
function proposalTargetsBundle(proposal, knownIds) {
  const needsTarget =
    proposal.action === 'retry_outbox_delivery' || proposal.action === 'review_recon_exception';
  if (proposal.targetId === null) return !needsTarget;
  return knownIds.has(proposal.targetId);
}

/** The agent may only cite and target things that were in the bundle we sent. Anything else is stripped, whatever the AI said. */
function guardInvestigation(
  /** @type {z.infer<typeof investigationBody>} */ body,
  /** @type {Set<string>} */ knownIds,
) {
  const evidence = body.report.evidence.filter((e) => knownIds.has(e));
  let proposal = {
    action: body.report.proposal.action,
    targetId: body.report.proposal.targetId ?? null,
    reason: body.report.proposal.reason ?? '',
  };
  if (!proposalTargetsBundle(proposal, knownIds)) proposal = { ...DROPPED_PROPOSAL };
  let rootCause = body.report.rootCause;
  if (rootCause !== 'no_fault_found' && rootCause !== 'inconclusive' && evidence.length === 0) {
    rootCause = 'inconclusive';
    proposal = {
      action: 'none',
      targetId: null,
      reason: 'no valid evidence supports the diagnosis',
    };
  }
  return {
    report: {
      ...body.report,
      summary: scrubIds(body.report.summary, knownIds),
      rootCause,
      evidence,
      proposal: { ...proposal, reason: scrubIds(proposal.reason, knownIds) },
    },
    trace: body.trace,
    steps: body.steps,
  };
}

/** Never trust the model's citations: keep a sentence only if it cites ids the AI service says it retrieved. */
function guardCopilot(/** @type {z.infer<typeof copilotBody>} */ body) {
  const known = new Set(body.retrieved);
  const sentences = body.sentences
    .filter((s) => s.cites.length > 0 && s.cites.every((c) => known.has(c)))
    .map((s) => ({ ...s, text: scrubIds(s.text) }));
  const dropped = body.sentences.length - sentences.length;
  if (!body.answerable || sentences.length === 0)
    return { ...body, answerable: false, sentences: [], answer: IDK, dropped };
  return { ...body, sentences, answer: sentences.map((s) => s.text).join(' '), dropped };
}

/** @param {unknown} body @returns {RiskResult} a validated score, or the review fallback */
function guardScore(body) {
  const b =
    /** @type {{ decision?: unknown, riskScore?: unknown, topReasons?: unknown, modelVersion?: unknown } | null | undefined} */ (
      body
    );
  const decision = /** @type {RiskResult['decision']} */ (b?.decision);
  const decisionOk = ['allow', 'review', 'block'].includes(decision);
  if (!b || !decisionOk || typeof b.riskScore !== 'number' || !Array.isArray(b.topReasons))
    return FALLBACK;
  return {
    riskScore: b.riskScore,
    decision,
    topReasons: b.topReasons.map(String).slice(0, 5),
    ...(typeof b.modelVersion === 'string' ? { modelVersion: b.modelVersion.slice(0, 80) } : {}),
  };
}

/** @typedef {{ AI_URL?: string, AI_INTERNAL_TOKEN: string, AI_TIMEOUT_MS: number, COPILOT_TIMEOUT_MS?: number }} AiConfig */

/**
 * POSTs JSON to the AI service. Any failure (timeout, refused, non-2xx, bad JSON) is null.
 * @param {AiConfig} config
 * @param {typeof fetch} fetchImpl
 * @returns {(path: string, payload: unknown, timeoutMs: number) => Promise<unknown>}
 */
const poster = (config, fetchImpl) => async (path, payload, timeoutMs) => {
  try {
    const res = await fetchImpl(`${config.AI_URL}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': config.AI_INTERNAL_TOKEN,
        ...traceHeaders(),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
};

/**
 * Calls, then validates against a schema; a mismatch is null too.
 * @param {AiConfig} config
 * @param {ReturnType<typeof poster>} post
 */
const parsedPoster = (config, post) => {
  const slowMs = Math.max(config.AI_TIMEOUT_MS, config.COPILOT_TIMEOUT_MS ?? 0);
  /**
   * @template T
   * @param {string} path @param {unknown} payload @param {z.ZodType<T>} schema
   * @returns {Promise<T | null>}
   */
  async function postParsed(path, payload, schema) {
    if (!config.AI_URL) return null;
    const json = await post(path, payload, slowMs);
    const parsed = json === null ? null : schema.safeParse(json);
    return parsed?.success ? parsed.data : null;
  }
  return postParsed;
};

/**
 * @param {AiConfig} config
 * @param {typeof fetch} [fetchImpl]
 * @returns {AiClient}
 */
export function createAiClient(config, fetchImpl = fetch) {
  const post = poster(config, fetchImpl);
  const postParsed = parsedPoster(config, post);
  return {
    async evidencePack(bundle, reason, knownIds) {
      const body = await postParsed('/evidence-pack', { bundle, reason }, evidenceBody);
      return body && guardEvidence(body, knownIds);
    },
    async investigate(bundle, knownIds) {
      const body = await postParsed('/investigate', { bundle }, investigationBody);
      return body && guardInvestigation(body, knownIds);
    },
    async copilotAsk(question) {
      const body = await postParsed('/copilot/ask', { question }, copilotBody);
      return body && guardCopilot(body);
    },
    async score(input) {
      if (!config.AI_URL) return { ...FALLBACK, topReasons: ['ai_not_configured'] };
      const json = await post('/score', input, config.AI_TIMEOUT_MS);
      return json === null ? FALLBACK : guardScore(json);
    },
  };
}
