import crypto from 'node:crypto';
import type { DatabaseAdapter } from '../db/index.js';
import { hashApiKey } from './keys.js';
import { SETUP_TOKEN_BYTES, SETUP_TOKEN_PREFIX, SETUP_TOKEN_TTL_MS } from '../constants.js';

/**
 * First-run setup token lifecycle.
 *
 * A fresh installation gets a `setup_tokens` row instead of an admin account.
 * Every boot while that row exists issues a new single-use token (only its
 * SHA-256 digest is stored) that expires after SETUP_TOKEN_TTL_MS. Redeeming
 * it deletes the row and creates the first administrator in one transaction,
 * so setup can never reopen. The token has 256 bits of entropy, so a fast
 * digest is enough; it is kept apart from the API-key hashing scheme.
 */

export type SetupRejection = 'not_pending' | 'expired' | 'token_mismatch' | 'users_exist';

export type IssueResult =
  | { status: 'none' }
  | { status: 'inconsistent' }
  | { status: 'issued'; token: string; expiresAt: string };

export type RedeemResult =
  | { ok: true; userId: string }
  | { ok: false; reason: SetupRejection };

export interface SetupStatus {
  /** A fresh installation is waiting for its first administrator. */
  pending: boolean;
  /** The pending token has expired; a restart issues a new one. */
  expired: boolean;
}

export function generateSetupToken(): string {
  return SETUP_TOKEN_PREFIX + crypto.randomBytes(SETUP_TOKEN_BYTES).toString('base64url');
}

export function hashSetupToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Mark a tenant as awaiting setup. Called inside the seed transaction. The
 * stored digest belongs to a discarded random value and is already expired,
 * so nothing can redeem it until the boot issues a real token.
 */
export async function createPendingSetup(db: DatabaseAdapter, tenantId: string): Promise<void> {
  await db.run(
    'INSERT INTO setup_tokens (tenant_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [tenantId, hashSetupToken(generateSetupToken()), new Date(0).toISOString()],
  );
}

/**
 * Issue a fresh setup token if the tenant is still awaiting setup, replacing
 * (and so invalidating) any earlier one. The new digest is committed before the
 * token is returned. A pending row next to existing users is inconsistent and
 * fails closed: no token is issued.
 */
export async function issueSetupToken(
  db: DatabaseAdapter,
  tenantId: string,
  now: Date = new Date(),
): Promise<IssueResult> {
  const token = generateSetupToken();
  const expiresAt = new Date(now.getTime() + SETUP_TOKEN_TTL_MS).toISOString();
  const updated = await db.run(
    `UPDATE setup_tokens SET token_hash = ?, expires_at = ?
     WHERE tenant_id = ? AND NOT EXISTS (SELECT 1 FROM users)`,
    [hashSetupToken(token), expiresAt, tenantId],
  );
  if (updated.changes === 1) return { status: 'issued', token, expiresAt };
  const row = await db.get<{ tenant_id: string }>('SELECT tenant_id FROM setup_tokens WHERE tenant_id = ?', [tenantId]);
  return row ? { status: 'inconsistent' } : { status: 'none' };
}

/** Whether the installation is awaiting setup. Never exposes token material. */
export async function getSetupStatus(db: DatabaseAdapter, now: Date = new Date()): Promise<SetupStatus> {
  const row = await db.get<{ expires_at: string }>(
    'SELECT expires_at FROM setup_tokens WHERE NOT EXISTS (SELECT 1 FROM users) LIMIT 1',
  );
  if (!row) return { pending: false, expired: false };
  return { pending: true, expired: row.expires_at <= now.toISOString() };
}

// SQLite transactions run BEGIN/COMMIT around an async callback on one shared
// connection, so two redemptions must not interleave. Serialize them in-process;
// the conditional delete stays the authoritative single-use guarantee.
let redemptionQueue: Promise<unknown> = Promise.resolve();

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = redemptionQueue.then(fn, fn);
  redemptionQueue = run.catch(() => undefined);
  return run;
}

export interface RedeemInput {
  tenantId: string;
  token: string;
  name: string;
  apiKey: string;
  now?: Date;
}

/** Follow-up run after the redemption commits but before the next one starts (e.g. audit). */
export type AfterRedeem = (result: RedeemResult) => Promise<void>;

/**
 * Redeem the setup token and create the first administrator. The token is
 * consumed only if the admin insert succeeds; any failure rolls the deletion
 * back so the same token stays usable until it expires.
 *
 * `afterCommit` runs outside the redemption transaction but still inside the
 * in-process queue, so its own writes (the audit log opens a transaction) can
 * never overlap the next redemption's BEGIN on SQLite's shared connection. It
 * must handle its own errors: the redemption has already committed.
 */
export function redeemSetupToken(db: DatabaseAdapter, input: RedeemInput, afterCommit?: AfterRedeem): Promise<RedeemResult> {
  return serialize(async () => {
    const result = await consumeSetupToken(db, input);
    if (afterCommit) await afterCommit(result);
    return result;
  });
}

async function consumeSetupToken(db: DatabaseAdapter, input: RedeemInput): Promise<RedeemResult> {
  const now = (input.now ?? new Date()).toISOString();
  const tokenHash = hashSetupToken(input.token);
  const apiKeyHash = hashApiKey(input.apiKey);
  const userId = crypto.randomUUID();
  const consumed = await db.transaction(async () => {
    const deleted = await db.run(
      `DELETE FROM setup_tokens
       WHERE tenant_id = ? AND token_hash = ? AND expires_at > ?
         AND NOT EXISTS (SELECT 1 FROM users)`,
      [input.tenantId, tokenHash, now],
    );
    if (deleted.changes !== 1) return false;
    await db.run(
      'INSERT INTO users (id, tenant_id, name, role, api_key_hash) VALUES (?, ?, ?, ?, ?)',
      [userId, input.tenantId, input.name, 'admin', apiKeyHash],
    );
    return true;
  });
  if (consumed) return { ok: true, userId };
  return { ok: false, reason: await classifyRejection(db, input.tenantId, tokenHash, now) };
}

/** Bounded reason for an audit entry; the client always gets one generic error. */
async function classifyRejection(
  db: DatabaseAdapter,
  tenantId: string,
  tokenHash: string,
  now: string,
): Promise<SetupRejection> {
  const users = await db.get<{ id: string }>('SELECT id FROM users LIMIT 1');
  if (users) return 'users_exist';
  const row = await db.get<{ token_hash: string; expires_at: string }>(
    'SELECT token_hash, expires_at FROM setup_tokens WHERE tenant_id = ?',
    [tenantId],
  );
  if (!row) return 'not_pending';
  if (row.token_hash !== tokenHash) return 'token_mismatch';
  return row.expires_at <= now ? 'expired' : 'token_mismatch';
}

/** Operator-facing boot banner. Printed once to the console, never to the app logger. */
export function formatSetupBanner(token: string, expiresAt: string, setupUrl: string): string {
  const rule = '='.repeat(60);
  return [
    '', rule,
    '  FIRST RUN — one-time setup token:',
    `  ${token}`,
    '',
    `  Open ${setupUrl} and enter this token to create the admin account.`,
    `  It expires at ${expiresAt} and works once. Restart the server for a new one.`,
    rule, '',
  ].join('\n');
}
