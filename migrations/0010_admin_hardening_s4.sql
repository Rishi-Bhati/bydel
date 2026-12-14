-- Bydel: admin hardening (S4, design/17-security.md 17.6 & 17.7).
-- Tracks active admin sessions (idle + absolute timeout, revoke-all) and login lockout buckets (HMAC-keyed, no raw IPs).

CREATE TABLE admin_sessions (
  jti         TEXT PRIMARY KEY,
  generation  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  revoked_at  INTEGER,
  user_agent  TEXT,
  ip_hash     TEXT
);

CREATE INDEX admin_sessions_expires_idx ON admin_sessions(expires_at);
CREATE INDEX admin_sessions_active_idx ON admin_sessions(revoked_at, expires_at);

CREATE TABLE admin_login_attempts (
  key           TEXT PRIMARY KEY,
  failures      INTEGER NOT NULL DEFAULT 0,
  first_fail_at INTEGER NOT NULL,
  locked_until  INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX admin_login_attempts_updated_idx ON admin_login_attempts(updated_at);

UPDATE instance SET schema_version = 10;
