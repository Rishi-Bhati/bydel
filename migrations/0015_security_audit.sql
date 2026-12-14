-- Bydel: security audit fixes (migration 0015).
-- 1. Single-use webhook replay token guard (Mailgun timestamp+token replay protection).
-- 2. Per-project scoping column on message_latency (cross-project dashboard isolation).

CREATE TABLE IF NOT EXISTS webhook_replay_tokens (
  token_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_replay_tokens_exp ON webhook_replay_tokens(expires_at);

ALTER TABLE message_latency ADD COLUMN project_id TEXT;

CREATE INDEX IF NOT EXISTS idx_message_latency_proj_bucket
  ON message_latency(project_id, bucket_hour, connection_id, kind);

-- Do not touch instance.schema_version here: higher migrations (e.g. 0019) may
-- already have run on an instance before 0015 is applied.
