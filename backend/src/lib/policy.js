// Tags a middleware with the policy it enforces, so a test can walk every route and prove none skipped a rule (Phase 3).

/** @typedef {{ kind: 'auth' | 'permission' | 'rateLimit' | 'idempotency' | 'validate', [k: string]: unknown }} Policy */

/** @typedef {(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => void} Handler */

/**
 * @template {Function} F
 * @param {F} fn @param {Policy[]} policies
 * @returns {F}
 */
export function tag(fn, ...policies) {
  const existing =
    /** @type {{ policies?: Policy[] }} */ (/** @type {unknown} */ (fn)).policies ?? [];
  return Object.assign(fn, { policies: [...existing, ...policies] });
}

/** True when a Zod object rejects unknown keys (`.strict()` or `z.strictObject`). @param {import('zod').ZodTypeAny} schema */
export function isStrictObject(schema) {
  const def = /** @type {{ def?: { catchall?: { def?: { type?: string } } } }} */ (
    /** @type {unknown} */ (schema)
  ).def;
  return def?.catchall?.def?.type === 'never';
}

/** The field names a Zod object declares (so a test can attack each one). @param {import('zod').ZodTypeAny} schema @returns {string[]} */
export function shapeKeys(schema) {
  const def = /** @type {{ def?: { shape?: Record<string, unknown> } }} */ (
    /** @type {unknown} */ (schema)
  ).def;
  return Object.keys(def?.shape ?? {});
}
