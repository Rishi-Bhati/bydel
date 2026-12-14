-- Bydel: atomic single-use TOTP recovery codes (security audit round 3, F4).
-- Each recovery code hash is stored as its own row so consumption is a single
-- atomic DELETE ... WHERE hash = ? requiring meta.changes === 1.

CREATE TABLE IF NOT EXISTS admin_recovery_codes (
  hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

UPDATE instance SET schema_version = 21;
