-- Bydel: security S2 (design/17-security.md 17.3, 17.4, 17.7).
-- Adds per-project encrypted Turnstile secret storage and single-use token replay tracking.

CREATE TABLE project_turnstile (
  project_id     TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  secret_key_enc TEXT,
  updated_at     TEXT NOT NULL
);

CREATE TABLE turnstile_used_tokens (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  used_at    INTEGER NOT NULL,
  PRIMARY KEY (project_id, token_hash)
);
CREATE INDEX turnstile_used_tokens_used_at_idx ON turnstile_used_tokens(used_at);

UPDATE instance SET schema_version = 6;
