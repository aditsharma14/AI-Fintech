// Client for the live payment stream (F3): fetch-based SSE (EventSource cannot send an Authorization header), reconnect with capped
// exponential backoff, resume with Last-Event-ID.

/** @param {string} v */
function parseJson(v) {
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

/** One SSE frame from its raw lines. @param {string} raw */
function parseFrame(raw) {
  /** @type {{ id?: string, event?: string, data?: any }} */
  const f = {};
  for (const line of raw.split('\n')) {
    const i = line.indexOf(': ');
    if (i === -1) continue;
    const k = line.slice(0, i);
    const v = line.slice(i + 2);
    if (k === 'id') f.id = v;
    else if (k === 'event') f.event = v;
    else if (k === 'data') f.data = parseJson(v);
  }
  return f;
}

/** Frames from a growing buffer. `rest` is the unfinished tail. @param {string} rest @param {string} chunk */
export function parseSse(rest, chunk) {
  const parts = (rest + chunk).split('\n\n');
  const tail = parts.pop() ?? '';
  // Heartbeat comments and blank frames carry nothing.
  const frames = parts.filter((raw) => !raw.startsWith(':') && raw.trim() !== '').map(parseFrame);
  return { frames, rest: tail };
}

/**
 * Delay before retry number `attempt` (0-based): base * 2^attempt, capped, with jitter in [0.5, 1].
 * @param {number} attempt
 * @param {{ base?: number, max?: number, random?: () => number }} [o]
 */
export function backoffDelay(attempt, { base = 500, max = 30000, random = Math.random } = {}) {
  return Math.round(Math.min(max, base * 2 ** attempt) * (0.5 + random() / 2));
}

const RETRYABLE = new Set([401, 408, 425, 429]);

/** @typedef {'connecting'|'live'|'reconnecting'|'unavailable'} StreamState */
/** @typedef {{ type: string, data: any, resumed?: boolean, reconnect?: boolean }} StreamEvent */

/** Not found or forbidden: reconnecting will not help. @param {number} status */
const isFatal = (status) => status >= 400 && status < 500 && !RETRYABLE.has(status);

/**
 * @typedef
 * {{ getToken: () => string | null, refresh?: () => Promise<unknown>, onEvent: (e: StreamEvent) => void,
 *     onState: (s: StreamState) => void, fetchImpl: typeof fetch, url: string }}
 * Wiring
 */
/** @typedef {{ closed: boolean, lastId: string | undefined, attempt: number, connectedBefore: boolean, ctl: AbortController }} Session */

/** @param {Wiring} w @param {Session} c @param {StreamState} s */
const setState = (w, c, s) => !c.closed && w.onState(s);

/** @param {Wiring} w @param {Session} c @param {{ id?: string, event?: string, data?: any }} f */
function handleFrame(w, c, f) {
  if (f.id) c.lastId = f.id;
  if (f.event === 'ready') {
    c.attempt = 0; // a stream that came up counts as success: the next drop starts from the base delay
    setState(w, c, 'live');
    w.onEvent({
      type: 'ready',
      data: f.data,
      resumed: Boolean(f.data?.resumed),
      reconnect: c.connectedBefore,
    });
    c.connectedBefore = true;
  } else if (f.event === 'payment' || f.event === 'reset')
    w.onEvent({ type: f.event, data: f.data });
}

/** @param {Wiring} w @param {Session} c @param {Response} res */
async function readFrames(w, c, res) {
  const reader = /** @type {ReadableStream<Uint8Array>} */ (res.body).getReader();
  const dec = new TextDecoder();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const parsed = parseSse(rest, dec.decode(value, { stream: true }));
    rest = parsed.rest;
    parsed.frames.forEach((f) => handleFrame(w, c, f));
  }
}

/** One connection attempt. @param {Wiring} w @param {Session} c @returns {Promise<'fatal' | 'ended'>} */
async function connectOnce(w, c) {
  const headers = /** @type {Record<string, string>} */ ({ accept: 'text/event-stream' });
  const token = w.getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (c.lastId) headers['last-event-id'] = c.lastId;
  // no-store: Firefox queues a second request for the same URL behind an open cacheable one, which would stall a second tab.
  const { fetchImpl } = w; // called without a receiver: the browser's fetch throws "Illegal invocation" as a method
  const res = await fetchImpl(w.url, {
    headers,
    signal: c.ctl.signal,
    credentials: 'include',
    cache: 'no-store',
  });
  if (res.status === 401 && w.refresh) await w.refresh();
  if (!res.ok) {
    if (isFatal(res.status)) return 'fatal';
    throw new Error(`stream answered ${res.status}`);
  }
  await readFrames(w, c, res);
  return 'ended';
}

/**
 * @param
 *   {{ getToken: () => string | null, refresh?: () => Promise<unknown>, onEvent: (e: StreamEvent) => void,
 *     onState: (s: StreamState) => void, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, random?: () => number,
 *     url?: string }}
 *   o
 */
export function connectPaymentStream({
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  random = Math.random,
  fetchImpl = fetch,
  url = '/api/v1/payments/stream',
  ...rest
}) {
  /** @type {Wiring} */
  const w = { ...rest, fetchImpl, url };
  /** @type {Session} */
  const c = {
    closed: false,
    lastId: undefined,
    attempt: 0,
    connectedBefore: false,
    ctl: new AbortController(),
  };

  (async () => {
    setState(w, c, 'connecting');
    while (!c.closed) {
      try {
        if ((await connectOnce(w, c)) === 'fatal') {
          setState(w, c, 'unavailable');
          return;
        }
      } catch {
        // dropped or refused: fall through to the retry
      }
      if (c.closed) return;
      setState(w, c, 'reconnecting');
      await sleep(backoffDelay(c.attempt++, { random }));
    }
  })();

  return {
    close() {
      c.closed = true;
      c.ctl.abort();
    },
  };
}
