// Envelope helpers shared by the demo API handlers (same shapes as the real /api/v1).

export const ok = (/** @type {any} */ data, status = 200, meta = /** @type {any} */ ({})) => ({
  status,
  body: { success: true, data, error: null, meta },
});

export const fail = (
  /** @type {number} */ status,
  /** @type {string} */ code,
  /** @type {string} */ message,
) => ({ status, body: { success: false, data: null, error: { code, message }, meta: {} } });

export const notFound = (/** @type {string} */ what) => fail(404, 'NOT_FOUND', `${what} not found`);

export const summary = (/** @type {any} */ { timeline: _t, ...p }) => p;

export const find = (/** @type {any[]} */ rows, /** @type {string} */ id) =>
  rows.find((r) => r.id === id);

export const page = (
  /** @type {any[]} */ rows,
  /** @type {Record<string,string>} */ q,
  /** @type {(r:any)=>boolean} */ keep = () => true,
) => {
  const limit = Math.min(Number(q.limit) || 20, 100);
  const after = q.cursor ? rows.findIndex((r) => r.id === q.cursor) + 1 : 0;
  const matching = rows.slice(after).filter(keep);
  const items = matching.slice(0, limit);
  return ok(items, 200, {
    nextCursor: matching.length > limit ? items[items.length - 1].id : null,
    limit,
  });
};
