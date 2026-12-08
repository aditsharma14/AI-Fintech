// Builds the single response envelope shape used by every endpoint (rule 9).

/**
 * @param {unknown} data
 * @param {Record<string, unknown>} [meta]
 */
export function ok(data, meta = {}) {
  return { success: true, data, error: null, meta };
}

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [meta]
 */
export function fail(code, message, meta = {}) {
  return { success: false, data: null, error: { code, message }, meta };
}
