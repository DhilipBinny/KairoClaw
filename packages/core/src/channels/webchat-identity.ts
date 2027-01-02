/**
 * Account checks for web chat connections.
 *
 * A socket is bound to one account for its whole life: the account is resolved
 * from the key sent in the first successful `auth` frame, must belong to this
 * server's tenant, and is re-checked before account-bound work so a
 * deactivated or moved account stops working on sockets that are already open.
 */

import { findUserByApiKey, type MinimalDb } from '../auth/keys.js';

export type WebchatRole = 'admin' | 'user';

export type WebchatKeyResult =
  | { kind: 'user'; id: string; role: WebchatRole; credentialHash: string | null }
  | { kind: 'inactive' }
  | { kind: 'unknown' };

interface UserRow {
  id: string;
  tenant_id: string;
  role: string;
  active: number;
  api_key_hash?: string | null;
}

function toRole(role: string): WebchatRole {
  return role === 'admin' ? 'admin' : 'user';
}

/**
 * Resolve an API key to an account of `tenantId`. A key from another tenant is
 * reported as unknown, the same as a key that matches nobody, so a connection
 * can't learn which tenants exist.
 */
export async function resolveWebchatKey(
  db: MinimalDb,
  token: string,
  tenantId: string,
): Promise<WebchatKeyResult> {
  const user = await findUserByApiKey<UserRow>(db, token);
  if (!user || user.tenant_id !== tenantId) return { kind: 'unknown' };
  if (!user.active) return { kind: 'inactive' };
  return { kind: 'user', id: user.id, role: toRole(user.role), credentialHash: user.api_key_hash ?? null };
}

/**
 * Current role of a previously resolved account, or null when it no longer
 * exists, was deactivated, no longer belongs to `tenantId` or its key was
 * replaced since the connection signed in with `credentialHash`.
 */
export async function revalidateWebchatUser(
  db: MinimalDb,
  userId: string,
  tenantId: string,
  credentialHash: string | null,
): Promise<WebchatRole | null> {
  const user = await db.get<UserRow>('SELECT id, tenant_id, role, active, api_key_hash FROM users WHERE id = ?', [userId]);
  if (!user || user.tenant_id !== tenantId || !user.active) return null;
  if ((user.api_key_hash ?? null) !== credentialHash) return null;
  return toRole(user.role);
}

/**
 * The account's stored role (admin, user or viewer) while it is active in
 * `tenantId`, or null. Unlike the connection's role it keeps viewers apart,
 * for settings that treat them differently (who may choose a chat's model).
 */
export async function activeAccountRole(db: MinimalDb, userId: string, tenantId: string): Promise<string | null> {
  const user = await db.get<UserRow>('SELECT id, tenant_id, role, active FROM users WHERE id = ?', [userId]);
  return user && user.tenant_id === tenantId && user.active ? user.role : null;
}

/** Decode a socket frame; null unless it is a JSON object. */
export function parseFrame(raw: Buffer | string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
