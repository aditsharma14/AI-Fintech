// Signs and delivers gateway webhooks to the API; CHAOS mode duplicates, delays and reorders them.
import { randomUUID } from 'node:crypto';
import { traceHeaders } from '../src/lib/trace.js';
import { SIGNATURE_HEADER, signHeader } from '../src/lib/webhookSignature.js';

/**
 * @param {{
 *   apiUrl: string,
 *   secrets: Record<string, string>,
 *   chaos: boolean,
 *   chaosMaxDelayMs: number,
 *   sleep: (ms: number) => Promise<void>,
 *   random: () => number,
 *   fetchImpl: typeof fetch,
 * }} cfg
 */
export function createWebhookSender(cfg) {
  /** @type {Set<Promise<void>>} */
  const inFlight = new Set();

  /** @param {string} gateway @param {string} body @param {string} eventId @param {Record<string, string>} trace */
  async function post(gateway, body, eventId, trace) {
    try {
      await cfg.fetchImpl(`${cfg.apiUrl}/api/v1/webhooks/${gateway}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [SIGNATURE_HEADER]: signHeader(cfg.secrets[gateway], body),
          'x-aegis-event-id': eventId,
          ...trace,
        },
        body,
      });
    } catch {
      // The API may be down; a real gateway would retry, the mock just drops it (the poller recovers).
    }
  }

  /** @param {() => Promise<void>} job */
  function track(job) {
    const p = job().finally(() => inFlight.delete(p));
    inFlight.add(p);
  }

  /**
   * @param {string} gateway
   * @param {string} type e.g. payment.captured
   * @param {Record<string, unknown>} data
   */
  function send(gateway, type, data) {
    const eventId = `evt_${randomUUID()}`;
    const trace = traceHeaders(); // captured now: delivery may happen later, outside the request
    // Signed body is built once; every copy is byte-identical, as with a real gateway retry.
    const body = JSON.stringify({
      id: eventId,
      type,
      gateway,
      createdAt: new Date().toISOString(),
      data,
    });
    const copies = cfg.chaos ? 1 + Math.floor(cfg.random() * 3) : 1;
    for (let i = 0; i < copies; i++) {
      const delay = cfg.chaos ? Math.floor(cfg.random() * cfg.chaosMaxDelayMs) : 0;
      track(async () => {
        if (delay > 0) await cfg.sleep(delay);
        await post(gateway, body, eventId, trace);
      });
    }
    return eventId;
  }

  /** Resolves when every queued delivery has been attempted (tests and graceful shutdown). */
  async function drain() {
    while (inFlight.size > 0) await Promise.all([...inFlight]);
  }

  return { send, drain };
}
