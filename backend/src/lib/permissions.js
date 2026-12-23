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
  'audit:read': ['owner'],
  'team:manage': ['owner'],
};

/** What an API key may be limited to: every permission except those that manage keys or read the audit log (a key never escalates). */
export const KEY_SCOPES = Object.keys(PERMISSIONS).filter(
  (p) => p !== 'apikeys:manage' && p !== 'audit:read' && p !== 'team:manage',
);

/** A key created without explicit scopes gets what a developer can do, minus key management. */
export const DEFAULT_KEY_SCOPES = KEY_SCOPES.filter((p) => PERMISSIONS[p].includes('developer'));

/** @param {'owner'|'developer'|'viewer'} role @param {string} permission */
export function can(role, permission) {
  return PERMISSIONS[permission]?.includes(role) ?? false;
}
