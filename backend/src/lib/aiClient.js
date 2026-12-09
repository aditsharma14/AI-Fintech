// Client for the AI scoring service. It can only fetch a score; any failure degrades to "review", never to a block.

/**
 * @typedef {{ riskScore: number | null, decision: 'allow' | 'review' | 'block', topReasons: string[], modelVersion?: string }} RiskResult
 * @typedef {{ amount: number, currency: string, gateway: string, hourOfDay: number, attemptsLastHour: number, merchantVelocity1h?: number, tokenVelocity1h?: number, ipVelocity1h?: number, amountToMedianRatio?: number, newDevice?: boolean }} ScoreInput
 * @typedef {{ score(input: ScoreInput): Promise<RiskResult> }} AiClient
 */

import { traceHeaders } from './trace.js';

/** Used whenever scoring is impossible; payments must never stop because the AI is down. */
export const FALLBACK = /** @type {RiskResult} */ ({
  riskScore: null,
  decision: 'review',
  topReasons: ['ai_unavailable'],
});

/** @param {{ AI_URL?: string, AI_INTERNAL_TOKEN: string, AI_TIMEOUT_MS: number }} config @param {typeof fetch} [fetchImpl] @returns {AiClient} */
export function createAiClient(config, fetchImpl = fetch) {
  return {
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
