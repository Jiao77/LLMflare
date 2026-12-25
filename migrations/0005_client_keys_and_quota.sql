CREATE TABLE client_key_migration (
  id INTEGER PRIMARY KEY CHECK (id = 1)
);

CREATE TABLE client_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  requests_per_minute INTEGER,
  daily_request_limit INTEGER,
  monthly_token_limit INTEGER,
  max_output_tokens_per_request INTEGER
);

-- This ledger outlives dashboard operations such as deleting a provider.
CREATE TABLE client_quota_events (
  id TEXT PRIMARY KEY,
  client_key_id TEXT NOT NULL,
  admitted_at INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  known_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_client_quota_key_time ON client_quota_events (client_key_id, admitted_at);
CREATE INDEX idx_client_quota_time ON client_quota_events (admitted_at);

INSERT INTO client_quota_events (id, client_key_id, admitted_at, total_tokens, known_tokens)
SELECT id, client_key_id, created_at, COALESCE(total_tokens, 0), known_tokens
FROM usage_events WHERE created_at >= (unixepoch() - 32 * 86400) * 1000;
