-- Bydel: security S3 (design/17-security.md 17.3, 17.7).
-- Adds per-project attack mode state & signup rate windows, plus the editable disposable-domain list.

CREATE TABLE project_attack_state (
  project_id          TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  manual_enabled      INTEGER NOT NULL DEFAULT 0 CHECK (manual_enabled IN (0, 1)),
  auto_active         INTEGER NOT NULL DEFAULT 0 CHECK (auto_active IN (0, 1)),
  auto_triggered_at   TEXT,
  auto_reason         TEXT,
  baseline_per_window REAL NOT NULL DEFAULT 0,
  last_window_count   INTEGER NOT NULL DEFAULT 0,
  quiet_windows       INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL
);

CREATE TABLE signup_rate_windows (
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, window_start)
);
CREATE INDEX signup_rate_windows_project_idx ON signup_rate_windows(project_id, window_start DESC);

CREATE TABLE disposable_domains (
  domain     TEXT PRIMARY KEY,
  source     TEXT NOT NULL DEFAULT 'builtin' CHECK (source IN ('builtin', 'custom')),
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO instance_defaults (key, value) VALUES ('block_disposable_domains', 'off');

INSERT OR IGNORE INTO disposable_domains (domain, source, created_at) VALUES
  ('10minutemail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('10minutemail.net', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('burnermail.io', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('discard.email', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('dispostable.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('emailondeck.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('fakeinbox.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('getairmail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('getnada.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('guerrillamail.biz', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('guerrillamail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('guerrillamail.de', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('guerrillamail.net', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('guerrillamail.org', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('guerrillamailblock.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('harakirimail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('inboxbear.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('mailcatch.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('maildrop.cc', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('mailinator.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('mailinator.net', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('mailnesia.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('mintemail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('mohmal.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('mytemp.email', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('nada.email', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('pokemail.net', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('sharklasers.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('spam4.me', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('spambox.us', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('spamgourmet.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('temp-mail.io', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('temp-mail.org', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('tempail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('tempinbox.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('tempmail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('tempmail.net', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('tempmailaddress.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('throwaway.email', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('throwawaymail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('tmpmail.net', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('tmpmail.org', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('trashmail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('trashmail.me', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('trashmail.net', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('yopmail.com', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('yopmail.fr', 'builtin', '2026-01-01T00:00:00.000Z'),
  ('yopmail.net', 'builtin', '2026-01-01T00:00:00.000Z');

UPDATE instance SET schema_version = 5;
