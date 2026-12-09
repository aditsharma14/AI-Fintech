// Client for the AI scoring service. It can only fetch a score; any failure degrades to "review", never to a block.

/**
 * @typedef {{ riskScore: number | null, decision: 'allow' | 'review' | 'block', topReasons: string[], modelVersion?: string }} RiskResult
 * @typedef {{ amount: number, currency: string, gateway: string, hourOfDay: number, attemptsLastHour: number, merchantVelocity1h?: number, tokenVelocity1h?: number, ipVelocity1h?: number, amountToMedianRatio?: number, newDevice?: boolean }} ScoreInput
 * @typedef {{ answerable: boolean, answer: string, sentences: { text: string, cites: string[] }[], retrieved: string[], dropped: number }} CopilotAnswer
 * @typedef {{ score(input: ScoreInput): Promise<RiskResult>, copilotAsk?(question: string): Promise<CopilotAnswer | null> }} AiClient
 */

import { z } from 'zod';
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

/** @param {{ AI_URL?: string, AI_INTERNAL_TOKEN: string, AI_TIMEOUT_MS: number, COPILOT_TIMEOUT_MS?: number }} config @param {typeof fetch} [fetchImpl] @returns {AiClient} */
export function createAiClient(config, fetchImpl = fetch) {
  return {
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
