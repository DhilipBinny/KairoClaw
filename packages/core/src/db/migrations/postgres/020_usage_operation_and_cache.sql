-- What each usage record paid for, prompt-cache tokens priced at their own
-- rates, whether the cost is known, and whether the call completed.
ALTER TABLE usage_records ADD COLUMN operation TEXT NOT NULL DEFAULT 'chat';
ALTER TABLE usage_records ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN priced INTEGER NOT NULL DEFAULT 1 CHECK (priced IN (0, 1));
ALTER TABLE usage_records ADD COLUMN outcome TEXT NOT NULL DEFAULT 'success';

UPDATE usage_records SET operation = 'image' WHERE provider LIKE '%:image';

-- Chat records stored at $0 came from models without a known price or from
-- calls whose token usage was never reported. Local Ollama models are free.
UPDATE usage_records SET priced = 0
WHERE operation = 'chat' AND COALESCE(cost_usd, 0) = 0 AND provider <> 'ollama';

-- Double precision, matching SQLite REAL, so small per-call costs keep their accuracy.
ALTER TABLE usage_records ALTER COLUMN cost_usd TYPE DOUBLE PRECISION;
