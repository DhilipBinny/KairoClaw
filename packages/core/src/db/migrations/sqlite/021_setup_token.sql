-- Pending first-run setup. A row exists only while a fresh installation is
-- waiting for its first administrator; redeeming the setup token deletes it.
-- Existing installations never get a row, so public setup cannot reopen.
-- token_hash is a SHA-256 digest; expires_at is a UTC ISO-8601 timestamp.
CREATE TABLE IF NOT EXISTS setup_tokens (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
