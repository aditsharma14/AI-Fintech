// Per-request principal and validated input kept in WeakMaps, so we need no Express type augmentation.

/** @typedef {{ merchantId: string, userId: string | null, role: 'owner'|'developer'|'viewer', kind: 'user'|'apikey', keyId?: string, scopes?: string[] }} Principal */

/** The principal as the audit log records it. @param {Principal} p */
export const actorOf = (p) => ({
  merchantId: p.merchantId,
  userId: p.userId,
  kind: p.kind,
  keyId: p.keyId,
});

/** @type {WeakMap<object, Principal>} */
const principals = new WeakMap();
/** @type {WeakMap<object, Record<string, unknown>>} */
const validated = new WeakMap();

/** @param {object} req @param {Principal} principal */
export function setPrincipal(req, principal) {
  principals.set(req, principal);
}

/** @param {object} req @returns {Principal} */
export function getPrincipal(req) {
  const p = principals.get(req);
  if (!p) throw new Error('getPrincipal called on an unauthenticated route');
  return p;
}

/** @param {object} req @param {'body'|'query'|'params'} part @param {unknown} value */
export function setValidated(req, part, value) {
  const current = validated.get(req) ?? {};
  current[part] = value;
  validated.set(req, current);
}

/** @param {object} req @param {'body'|'query'|'params'} part */
export function getValidated(req, part) {
  return validated.get(req)?.[part];
}
