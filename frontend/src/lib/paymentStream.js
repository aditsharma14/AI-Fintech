// Client for the live payment stream (F3): fetch-based SSE (EventSource cannot send an Authorization header), reconnect with capped exponential backoff, resume with Last-Event-ID.

/** Frames from a growing buffer. `rest` is the unfinished tail. @param {string} rest @param {string} chunk */
export function parseSse(rest, chunk) {
  const parts = (rest + chunk).split('\n\n');
  const tail = parts.pop() ?? '';
  const frames = [];
  for (const raw of parts) {
    if (raw.startsWith(':') || raw.trim() === '') continue; // heartbeat comment
    /** @type {{ id?: string, event?: string, data?: any }} */
    const f = {};
    for (const line of raw.split('\n')) {
      const i = line.indexOf(': ');
      if (i === -1) continue;
      const k = line.slice(0, i);
      const v = line.slice(i + 2);
      if (k === 'id') f.id = v;
      else if (k === 'event') f.event = v;
      else if (k === 'data') {
        try {
          f.data = JSON.parse(v);
        } catch {
          f.data = null;
        }
      }
    }
    frames.push(f);
  }
  return { frames, rest: tail };
}

/** Delay before retry number `attempt` (0-based): base * 2^attempt, capped, with jitter in [0.5, 1]. @param {number} attempt @param {{ base?: number, max?: number, random?: () => number }} [o] */
export function backoffDelay(attempt, { base = 500, max = 30000, random = Math.random } = {}) {
  return Math.round(Math.min(max, base * 2 ** attempt) * (0.5 + random() / 2));
}

const RETRYABLE = new Set([401, 408, 425, 429]);

/**
 * @param {{ getToken: () => string | null, refresh?: () => Promise<unknown>, onEvent: (e: { type: string, data: any, resumed?: boolean, reconnect?: boolean }) => void, onState: (s: 'connecting'|'live'|'reconnecting'|'unavailable') => void, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, random?: () => number, url?: string }} o
 */
export function connectPaymentStream({
  getToken,
  refresh,
  onEvent,
  onState,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  random = Math.random,
  url = '/api/v1/payments/stream',
}) {
  const ctl = new AbortController();
  let closed = false;
  let lastId = /** @type {string | undefined} */ (undefined);
  let attempt = 0;
  let connectedBefore = false;
  const set = (/** @type {'connecting'|'live'|'reconnecting'|'unavailable'} */ s) =>
    !closed && onState(s);

  (async () => {
    set('connecting');
    while (!closed) {
      try {
        const headers = /** @type {Record<string, string>} */ ({ accept: 'text/event-stream' });
        const token = getToken();
        if (token) headers.authorization = `Bearer ${token}`;
        if (lastId) headers['last-event-id'] = lastId;
        // no-store: Firefox queues a second request for the same URL behind an open cacheable one, which would stall a second tab.
        const res = await fetchImpl(url, {
          headers,
          signal: ctl.signal,
          credentials: 'include',
          cache: 'no-store',
        });
        if (res.status === 401 && refresh) await refresh();
        if (!res.ok) {
          if (res.status >= 400 && res.status < 500 && !RETRYABLE.has(res.status)) {
            set('unavailable'); // not found or forbidden: reconnecting will not help
            return;
          }
          throw new Error(`stream answered ${res.status}`);
        }
        const reader = /** @type {ReadableStream<Uint8Array>} */ (res.body).getReader();
        const dec = new TextDecoder();
        let rest = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const parsed = parseSse(rest, dec.decode(value, { stream: true }));
          rest = parsed.rest;
          for (const f of parsed.frames) {
            if (f.id) lastId = f.id;
            if (f.event === 'ready') {
              attempt = 0; // a stream that came up counts as success: the next drop starts from the base delay
              set('live');
              onEvent({
                type: 'ready',
                data: f.data,
                resumed: Boolean(f.data?.resumed),
                reconnect: connectedBefore,
              });
              connectedBefore = true;
            } else if (f.event === 'payment' || f.event === 'reset')
              onEvent({ type: f.event, data: f.data });
          }
        }
      } catch {
        if (closed) return;
      }
      if (closed) return;
      set('reconnecting');
      await sleep(backoffDelay(attempt++, { random }));
    }
  })();

  return {
    close() {
      closed = true;
      ctl.abort();
    },
  };
}
