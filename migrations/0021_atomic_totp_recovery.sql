-- Bydel: atomic single-use TOTP recovery codes (security audit round 3, F4).
-- Each recovery code hash is stored as its own row so consumption is a single
-- atomic DELETE ... WHERE hash = ? requiring meta.changes === 1.

CREATE TABLE IF NOT EXISTS admin_recovery_codes (
  hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- Move recovery codes stored by earlier builds (a JSON array in settings) into
-- the table, then drop the old key so there is a single source of truth.
INSERT OR IGNORE INTO admin_recovery_codes (hash, created_at)
  SELECT j.value, CAST(strftime('%s', 'now') AS INTEGER)
  FROM settings s, json_each(s.value) j
  WHERE s.key = 'admin_totp_recovery_hashes' AND json_valid(s.value) AND j.type = 'text' AND length(j.value) > 0;
DELETE FROM settings WHERE key = 'admin_totp_recovery_hashes';

UPDATE instance SET schema_version = 21;
