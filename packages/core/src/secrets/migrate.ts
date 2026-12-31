/**
 * Migration: mcp-secrets.json → unified secrets.json
 *
 * Credentials in environment variables or .env are not imported: provider,
 * channel and tool keys are entered on the admin pages.
 * Idempotent — skips if secrets.json already exists and has data.
 * Does NOT delete original files (backward compat).
 */

import fs from 'node:fs';
import path from 'node:path';
import { SecretsStore } from './store.js';

/**
 * Migrate MCP secrets from mcp-secrets.json into the unified secrets.json.
 * This is a legacy migration — writes plaintext secrets.json which will then
 * be encrypted by SecretsStore constructor when a master key is available.
 * Returns the number of secrets migrated.
 */
export function migrateToSecretsStore(stateDir: string): number {
  // Use plaintext-only store (no master key, quiet) — encryption happens later in SecretsStore constructor
  const store = new SecretsStore(stateDir, null, { quiet: true });
  const secretsPath = path.join(stateDir, 'secrets.json');
  let migrated = 0;

  // Nothing to do once a store exists. An existing secrets.json, even an empty
  // or corrupt one, is left for SecretsStore to handle, never overwritten.
  if (fs.existsSync(path.join(stateDir, 'secrets.enc')) || fs.existsSync(secretsPath)) {
    return 0;
  }

  // Migrate MCP secrets from mcp-secrets.json
  const mcpSecretsPath = path.join(stateDir, 'mcp-secrets.json');
  if (fs.existsSync(mcpSecretsPath)) {
    try {
      const mcpSecrets = JSON.parse(fs.readFileSync(mcpSecretsPath, 'utf8')) as Record<string, Record<string, string>>;
      // Pre-create with restrictive permissions only once the legacy file has parsed
      fs.mkdirSync(path.dirname(secretsPath), { recursive: true });
      fs.writeFileSync(secretsPath, '{}', { mode: 0o600 });
      for (const [serverId, secrets] of Object.entries(mcpSecrets)) {
        if (secrets && typeof secrets === 'object') {
          store.setAll(`mcp.${serverId}`, secrets);
          migrated += Object.keys(secrets).length;
        }
      }
    } catch (e) {
      console.warn(`[secrets] Skipped mcp-secrets.json, which could not be read: ${(e as Error).message}. Re-enter those MCP keys on the admin page.`);
    }
  }

  if (migrated > 0) {
    console.info(`[secrets] Migrated ${migrated} secrets to secrets.json`);
  }

  return migrated;
}
