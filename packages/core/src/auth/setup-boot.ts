import type { DatabaseAdapter } from '../db/index.js';
import type { AuditService } from '../security/audit.js';
import { formatSetupBanner, issueSetupToken } from './setup.js';

export interface BootSetupOptions {
  db: DatabaseAdapter;
  tenantId: string;
  auditService?: AuditService;
  log: { warn(msg: string): void };
  /** The database was seeded on this boot, so this is the first token issued. */
  firstRun: boolean;
  /** Where the banner goes. Defaults to the console, bypassing the app logger. */
  write?: (text: string) => void;
}

/**
 * Rotate the setup token for an installation that is still awaiting its first
 * admin. Returns a function that shows the token once, or undefined when setup
 * is not pending.
 *
 * The token is written straight to the console, never to the application
 * logger, whose ring buffer and log files are readable from the admin UI and
 * outlive the token. Container or service-manager logs may still keep the
 * console line; the token expires and works only once.
 */
export async function issueBootSetupToken(opts: BootSetupOptions): Promise<((setupUrl: string) => void) | undefined> {
  const { db, tenantId, auditService, log, firstRun } = opts;
  const result = await issueSetupToken(db, tenantId);
  if (result.status === 'inconsistent') {
    log.warn('Setup is marked pending but users already exist; public setup stays closed. Check the setup_tokens table.');
    return undefined;
  }
  if (result.status === 'none') return undefined;

  try {
    await auditService?.log({
      tenantId,
      action: firstRun ? 'setup.token_issued' : 'setup.token_rotated',
      details: { expiresAt: result.expiresAt },
    });
  } catch {
    log.warn('Could not record the setup token audit entry');
  }

  const write = opts.write ?? ((text: string) => console.info(text));
  return (setupUrl: string) => write(formatSetupBanner(result.token, result.expiresAt, setupUrl));
}
