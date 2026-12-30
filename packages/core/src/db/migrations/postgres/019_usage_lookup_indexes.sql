-- Session cost lookups (session list, cron job costs) and per-user budget checks
-- filtered usage_records without a matching index and scanned the whole table.
CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_records(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_tenant_user_date ON usage_records(tenant_id, user_id, created_at);
-- Latest run per cron job (sessions are kept per run and grow over time).
CREATE INDEX IF NOT EXISTS idx_sessions_tenant_chat_created ON sessions(tenant_id, chat_id, created_at);
