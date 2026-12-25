// API client: keeps the access token in memory only, refreshes once on 401, unwraps the response envelope.

/** @type {string | null} */
let accessToken = null;
/** @type {(() => void) | null} */
let onAuthLost = null;

export const setAccessToken = (/** @type {string | null} */ t) => {
  accessToken = t;
};
export const getAccessToken = () => accessToken;
export const setOnAuthLost = (/** @type {(() => void) | null} */ fn) => {
  onAuthLost = fn;
};

export class ApiError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @param {RequestInit & { idempotent?: boolean }} init */
function buildHeaders(init) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('content-type', 'application/json');
  if (accessToken) headers.set('authorization', `Bearer ${accessToken}`);
  // Mutations always carry an Idempotency-Key so a double click or retry cannot create two payments/refunds.
  if (init.idempotent && !headers.has('idempotency-key'))
    headers.set('idempotency-key', crypto.randomUUID());
  return headers;
}

/**
 * After too many attempts the server says how long to wait (Retry-After); say it in words.
 * @param {Response} res
 * @returns {string | null}
 */
function waitMessage(res) {
  const seconds = Number(res.headers?.get('retry-after'));
  if (res.status !== 429 || !Number.isFinite(seconds) || seconds <= 0) return null;
  const minutes = Math.round(seconds / 60);
  const wait =
    seconds < 60 ? `${Math.ceil(seconds)} seconds` : `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return `Too many attempts. Try again in about ${wait}.`;
}

/** What a failed answer says: the wait when the server named one, else its own words. @param {Response} res @param {any} body */
const failureOf = (res, body) =>
  new ApiError(
    res.status,
    body?.error?.code ?? 'UNKNOWN',
    waitMessage(res) ?? body?.error?.message ?? 'Request failed',
  );

/** @param {Response} res @returns {Promise<any>} */
async function readEnvelope(res) {
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) throw failureOf(res, body);
  return body;
}

/** @param {string} path @param {RequestInit & { idempotent?: boolean }} [init] @param {boolean} [retried] */
async function request(path, init = {}, retried = false) {
  const res = await fetch(`/api/v1${path}`, {
    ...init,
    headers: buildHeaders(init),
    credentials: 'include',
  });
  if (res.status === 401 && !retried && !path.startsWith('/auth/')) {
    if (await refreshSession()) return request(path, init, true);
    onAuthLost?.();
  }
  return readEnvelope(res);
}

/** @returns {Promise<{ user: { id: string, email: string, role: string, merchantId: string } } | null>} */
export async function refreshSession() {
  try {
    const res = await fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'include' });
    const body = await res.json();
    if (!res.ok || !body.success) return null;
    accessToken = body.data.accessToken;
    return body.data;
  } catch {
    return null;
  }
}

/** @param {string} path @param {RequestInit} [init] returns `data` */
export const api = async (path, init) => (await request(path, init)).data;
/** @param {string} path returns `{ data, meta }` for paginated lists */
export const apiList = async (path) => {
  const body = await request(path);
  return { items: body.data, nextCursor: body.meta?.nextCursor ?? null, meta: body.meta ?? {} };
};
/**
 * POST/PUT with an Idempotency-Key. Pass the same `key` when retrying one logical action.
 * @param {string} path @param {unknown} [payload] @param {{ method?: string, key?: string }} [opts]
 */
export const mutate = async (path, payload, opts = {}) =>
  (
    await request(path, {
      method: opts.method ?? 'POST',
      body: payload === undefined ? undefined : JSON.stringify(payload),
      headers: opts.key ? { 'idempotency-key': opts.key } : undefined,
      idempotent: true,
    })
  ).data;
