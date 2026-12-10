// Client for the AI scoring service. It can only fetch a score; any failure degrades to "review", never to a block.

/**
 * @typedef {{ riskScore: number | null, decision: 'allow' | 'review' | 'block', topReasons: string[], modelVersion?: string }} RiskResult
 * @typedef {{ amount: number, currency: string, gateway: string, hourOfDay: number, attemptsLastHour: number, merchantVelocity1h?: number, tokenVelocity1h?: number, ipVelocity1h?: number, amountToMedianRatio?: number, newDevice?: boolean }} ScoreInput
 * @typedef {{ answerable: boolean, answer: string, sentences: { text: string, cites: string[] }[], retrieved: string[], dropped: number }} CopilotAnswer
 * @typedef {{ report: { rootCause: string, summary: string, evidence: string[], proposal: { action: string, targetId?: string | null, reason?: string } }, trace: Record<string, unknown>[], steps: number }} InvestigationResult
 * @typedef {{ score(input: ScoreInput): Promise<RiskResult>, copilotAsk?(question: string): Promise<CopilotAnswer | null>, evidencePack?(bundle: unknown, reason: string, knownIds: Set<string>): Promise<{ claims: { text: string, cites: string[] }[], facts: { id: string, kind: string, text: string }[], dropped: number } | null>, investigate?(bundle: unknown, knownIds: Set<string>): Promise<InvestigationResult | null> }} AiClient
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

/** @param {{ AI_URL?: string, AI_INTERNAL_TOKEN: string, AI_TIMEOUT_MS: number, COPILOT_TIMEOUT_MS?: number }} config @param {typeof fetch} [fetchImpl] @returns {AiClient} */
export function createAiClient(config, fetchImpl = fetch) {
  return {
    async evidencePack(bundle, reason, knownIds) {
      if (!config.AI_URL) return null;
      try {
        const res = await fetchImpl(`${config.AI_URL}/evidence-pack`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-token': config.AI_INTERNAL_TOKEN,
            ...traceHeaders(),
          },
          body: JSON.stringify({ bundle, reason }),
          signal: AbortSignal.timeout(
            Math.max(config.AI_TIMEOUT_MS, config.COPILOT_TIMEOUT_MS ?? 0),
          ),
        });
        if (!res.ok) return null;
        const body = evidenceBody.parse(await res.json());
        // A claim may cite only ids of the bundle we sent, and must cite something. The AI's own checks are not trusted.
        const claims = body.claims.filter(
          (c) => c.cites.length > 0 && c.cites.every((i) => knownIds.has(i)),
        );
        return {
          claims,
          facts: body.facts.filter((f) => knownIds.has(f.id)),
          dropped: body.dropped + (body.claims.length - claims.length),
        };
      } catch {
        return null;
      }
    },
    async investigate(bundle, knownIds) {
      if (!config.AI_URL) return null;
      try {
        const res = await fetchImpl(`${config.AI_URL}/investigate`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-token': config.AI_INTERNAL_TOKEN,
            ...traceHeaders(),
          },
          body: JSON.stringify({ bundle }),
          signal: AbortSignal.timeout(
            Math.max(config.AI_TIMEOUT_MS, config.COPILOT_TIMEOUT_MS ?? 0),
          ),
        });
        if (!res.ok) return null;
        const body = investigationBody.parse(await res.json());
        // The agent may only cite and target things that were in the bundle we sent. Anything else is stripped here, whatever the AI said.
        const evidence = body.report.evidence.filter((e) => knownIds.has(e));
        let proposal = {
          action: body.report.proposal.action,
          targetId: body.report.proposal.targetId ?? null,
          reason: body.report.proposal.reason ?? '',
        };
        const needsTarget =
          proposal.action === 'retry_outbox_delivery' ||
          proposal.action === 'review_recon_exception';
        if (
          (proposal.targetId !== null && !knownIds.has(proposal.targetId)) ||
          (needsTarget && proposal.targetId === null)
        )
          proposal = {
            action: 'none',
            targetId: null,
            reason: 'proposal dropped: it did not target something in the investigated bundle',
          };
        let rootCause = body.report.rootCause;
        if (
          rootCause !== 'no_fault_found' &&
          rootCause !== 'inconclusive' &&
          evidence.length === 0
        ) {
          rootCause = 'inconclusive';
          proposal = {
            action: 'none',
            targetId: null,
            reason: 'no valid evidence supports the diagnosis',
          };
        }
        return {
          report: { ...body.report, rootCause, evidence, proposal },
          trace: body.trace,
          steps: body.steps,
        };
      } catch {
        return null;
      }
    },
    async copilotAsk(question) {
      if (!config.AI_URL) return null;
      try {
        const res = await fetchImpl(`${config.AI_URL}/copilot/ask`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-token': config.AI_INTERNAL_TOKEN,
            ...traceHeaders(),
          },
          body: JSON.stringify({ question }),
          signal: AbortSignal.timeout(
            Math.max(config.AI_TIMEOUT_MS, config.COPILOT_TIMEOUT_MS ?? 0),
          ),
        });
        if (!res.ok) return null;
        const body = copilotBody.parse(await res.json());
        // Never trust the model's citations: keep a sentence only if it cites ids the AI service says it retrieved.
        const known = new Set(body.retrieved);
        const sentences = body.sentences.filter(
          (s) => s.cites.length > 0 && s.cites.every((c) => known.has(c)),
        );
        const dropped = body.sentences.length - sentences.length;
        if (!body.answerable || sentences.length === 0)
          return { ...body, answerable: false, sentences: [], answer: IDK, dropped };
        return { ...body, sentences, answer: sentences.map((s) => s.text).join(' '), dropped };
      } catch {
        return null; // timeout, connection refused, bad JSON, schema mismatch
      }
    },
    async score(input) {
      if (!config.AI_URL) return { ...FALLBACK, topReasons: ['ai_not_configured'] };
      try {
        const res = await fetchImpl(`${config.AI_URL}/score`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-token': config.AI_INTERNAL_TOKEN,
            ...traceHeaders(),
          },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(config.AI_TIMEOUT_MS),
        });
        if (!res.ok) return FALLBACK;
        const body = await res.json();
        const decisionOk = ['allow', 'review', 'block'].includes(body?.decision);
        if (!decisionOk || typeof body.riskScore !== 'number' || !Array.isArray(body.topReasons))
          return FALLBACK;
        return {
          riskScore: body.riskScore,
          decision: body.decision,
          topReasons: body.topReasons.map(String).slice(0, 5),
          ...(typeof body.modelVersion === 'string'
            ? { modelVersion: body.modelVersion.slice(0, 80) }
            : {}),
        };
      } catch {
        return FALLBACK; // timeout, connection refused, bad JSON
      }
    },
  };
}
