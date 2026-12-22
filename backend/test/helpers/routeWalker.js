// Test helper: lists every Express route with the policies of the middleware that guard it (tagged via lib/policy.js).

/** @typedef {{ kind: string, [k: string]: unknown }} Policy */
/** @typedef {{ method: string, path: string, policies: Policy[] }} RouteInfo */

/** @param {unknown} fn @returns {Policy[]} */
const policiesOf = (fn) => /** @type {{ policies?: Policy[] }} */ (fn).policies ?? [];

const join = (/** @type {string} */ a, /** @type {string} */ b) =>
  `${a}/${b}`.replace(/\/+/g, '/').replace(/\/$/, '') || '/';

/**
 * @param {any[]} stack @param {string} prefix @param {Array<{ scope: string, policies: Policy[] }>} inherited
 * @param {RouteInfo[]} out
 */
function walk(stack, prefix, inherited, out) {
  const applied = [...inherited];
  for (const layer of stack) {
    if (layer.route) {
      const path = join(prefix, layer.route.path);
      const own = layer.route.stack.flatMap((/** @type {{ handle: unknown }} */ l) =>
        policiesOf(l.handle),
      );
      const guards = applied.filter((a) => path.startsWith(a.scope)).flatMap((a) => a.policies);
      for (const method of Object.keys(layer.route.methods))
        out.push({ method: method.toUpperCase(), path, policies: [...guards, ...own] });
    } else if (layer.handle?.stack) {
      walk(layer.handle.stack, join(prefix, layer.rawPath ?? '/'), applied, out);
    } else {
      const policies = policiesOf(layer.handle);
      if (policies.length) applied.push({ scope: join(prefix, layer.rawPath ?? '/'), policies });
    }
  }
}

/** @param {import('express').Express} app @returns {RouteInfo[]} */
export function listRoutes(app) {
  /** @type {RouteInfo[]} */
  const out = [];
  walk(/** @type {any} */ (app).router.stack, '', [], out);
  return out;
}
