-- Bydel: scoped admin API tokens and CLI login flows (design/22-cli-and-agents.md, 22.1 & 22.2).

CREATE TABLE admin_tokens (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL,
  label        TEXT NOT NULL,
  scope        TEXT NOT NULL CHECK (scope IN ('read', 'draft', 'admin')),
  project_id   TEXT REFERENCES projects(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  last_used_at INTEGER,
  revoked_at   INTEGER
);

CREATE INDEX admin_tokens_hash_idx ON admin_tokens(token_hash);
CREATE INDEX admin_tokens_active_idx ON admin_tokens(revoked_at, expires_at);
CREATE INDEX admin_tokens_project_idx ON admin_tokens(project_id);

-- Short-lived one-time PKCE authorization codes for `bydel login` localhost callback (22.2).
CREATE TABLE admin_cli_auth_codes (
  code_hash        TEXT PRIMARY KEY,
  state            TEXT NOT NULL,
  code_challenge   TEXT NOT NULL,
  redirect_uri     TEXT NOT NULL,
  label            TEXT NOT NULL,
  scope            TEXT NOT NULL CHECK (scope IN ('read', 'draft', 'admin')),
  project_id       TEXT REFERENCES projects(id) ON DELETE CASCADE,
  token_expires_in INTEGER,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  used_at          INTEGER
);

CREATE INDEX admin_cli_auth_codes_expires_idx ON admin_cli_auth_codes(expires_at);

-- Device-code flow state for headless / SSH `bydel login --no-browser` (22.2).
CREATE TABLE admin_cli_device_codes (
  device_code_hash TEXT PRIMARY KEY,
  user_code        TEXT NOT NULL UNIQUE,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  label            TEXT,
  scope            TEXT CHECK (scope IS NULL OR scope IN ('read', 'draft', 'admin')),
  project_id       TEXT REFERENCES projects(id) ON DELETE CASCADE,
  token_expires_in INTEGER,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  interval_sec     INTEGER NOT NULL DEFAULT 5,
  last_polled_at   INTEGER,
  approved_at      INTEGER,
  consumed_at      INTEGER
);

CREATE INDEX admin_cli_device_codes_expires_idx ON admin_cli_device_codes(expires_at);
CREATE INDEX admin_cli_device_codes_user_code_idx ON admin_cli_device_codes(user_code);

UPDATE instance SET schema_version = 16;
