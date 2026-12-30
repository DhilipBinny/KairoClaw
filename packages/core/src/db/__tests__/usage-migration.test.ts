import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations', 'sqlite');
const OPERATION_MIGRATION = '020_usage_operation_and_cache.sql';
let sqlite: Database.Database;

function runMigrations(filter: (file: string) => boolean): void {
  for (const file of fs.readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort().filter(filter)) {
    sqlite.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
  }
}

function insertLegacy(provider: string, cost: number | null): void {
  sqlite.prepare(`INSERT INTO usage_records (tenant_id, model, provider, input_tokens, output_tokens, cost_usd)
    VALUES ('t', 'm', ?, 10, 10, ?)`).run(provider, cost);
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  runMigrations(f => f < OPERATION_MIGRATION);
  sqlite.prepare(`INSERT INTO tenants (id, name, slug) VALUES ('t', 'T', 't')`).run();
});

afterEach(() => sqlite.close());

describe('migration 020 on existing usage records', () => {
  it('classifies image rows and marks $0 chat rows from paid providers as unpriced', () => {
    insertLegacy('anthropic', 0.12);
    insertLegacy('kairo-premium', 0);
    insertLegacy('openai', null);
    insertLegacy('ollama', 0);
    insertLegacy('openai:image', 0.04);

    runMigrations(f => f === OPERATION_MIGRATION);

    const rows = sqlite.prepare('SELECT provider, operation, priced, outcome FROM usage_records ORDER BY id').all();
    expect(rows).toEqual([
      { provider: 'anthropic', operation: 'chat', priced: 1, outcome: 'success' },
      { provider: 'kairo-premium', operation: 'chat', priced: 0, outcome: 'success' },
      { provider: 'openai', operation: 'chat', priced: 0, outcome: 'success' },
      { provider: 'ollama', operation: 'chat', priced: 1, outcome: 'success' },
      { provider: 'openai:image', operation: 'image', priced: 1, outcome: 'success' },
    ]);
  });

  it('keeps existing totals unchanged', () => {
    insertLegacy('anthropic', 0.12);
    insertLegacy('openai:image', 0.04);
    const before = sqlite.prepare('SELECT SUM(cost_usd) as c, COUNT(*) as n FROM usage_records').get();

    runMigrations(f => f === OPERATION_MIGRATION);

    expect(sqlite.prepare('SELECT SUM(cost_usd) as c, COUNT(*) as n FROM usage_records').get()).toEqual(before);
  });

  it('rejects a priced flag other than 0 or 1', () => {
    runMigrations(f => f === OPERATION_MIGRATION);

    expect(() => sqlite.prepare(`INSERT INTO usage_records (tenant_id, model, provider, priced) VALUES ('t', 'm', 'p', 2)`).run())
      .toThrow(/CHECK/);
  });
});
