import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { SQLiteAdapter } from '../../db/index.js';
import { createModuleLogger, createServerLogger, logBuffer } from '../../observability/logger.js';
import { seedDatabase } from '../../db/seed.js';
import { issueBootSetupToken } from '../setup-boot.js';
import { AuditService } from '../../security/audit.js';
import { createMigratedDb, defaultTenantId } from './setup-db.js';

// Drives the boot issuance path with the production logger wiring (ring buffer
// plus rotated log files) and checks neither destination ever sees the token.
let db: SQLiteAdapter;
let stateDir: string;

beforeEach(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agw-setup-log-'));
  createServerLogger(stateDir);
  logBuffer.clear();
  db = await createMigratedDb();
  await seedDatabase(db, {});
});

afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function persistedLogText(): string {
  const logsDir = path.join(stateDir, 'logs');
  return fs.readdirSync(logsDir).map(f => fs.readFileSync(path.join(logsDir, f), 'utf8')).join('\n');
}

describe('boot setup token and the application logger', () => {
  it('reaches the console only, never the log ring or log files', async () => {
    const consoleInfo = vi.spyOn(globalThis.console, 'info').mockImplementation(() => undefined);
    const log = createModuleLogger('system');
    log.info('boot marker');

    const show = await issueBootSetupToken({
      db, tenantId: await defaultTenantId(db), auditService: new AuditService(db), log, firstRun: true,
    });
    show?.('http://localhost:18181/setup');

    const token = String(consoleInfo.mock.calls[0][0]).match(/agw_setup_[A-Za-z0-9_-]{43}/)?.[0];
    expect(token).toBeDefined();
    const ring = JSON.stringify(logBuffer.getAll());
    const files = persistedLogText();
    expect(ring).toContain('boot marker');
    expect(files).toContain('boot marker');
    expect(`${ring}\n${files}`).not.toContain(token);
    expect(`${ring}\n${files}`).not.toContain('FIRST RUN');
    expect(`${ring}\n${files}`).not.toContain('AGW_SETUP_REDACTED');
  });
});
