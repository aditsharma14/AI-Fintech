// The one place that maps roles to permissions; routes only ever ask `can(role, permission)`.

/** @type {Record<string, ReadonlyArray<'owner'|'developer'|'viewer'>>} */
export const PERMISSIONS = {
  'payments:read': ['owner', 'developer', 'viewer'],
  'payments:create': ['owner', 'developer'],
  'refunds:create': ['owner', 'developer'],
  'ledger:read': ['owner', 'developer', 'viewer'],
  'webhooks:read': ['owner', 'developer', 'viewer'],
  'webhooks:manage': ['owner', 'developer'],
  'apikeys:read': ['owner', 'developer'],
  'apikeys:manage': ['owner'],
};

/** @param {'owner'|'developer'|'viewer'} role @param {string} permission */
export function can(role, permission) {
  return PERMISSIONS[permission]?.includes(role) ?? false;
}
