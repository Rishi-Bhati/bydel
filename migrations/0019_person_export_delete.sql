-- Bydel: per-person export and deletion across projects (design/13-admin.md).
-- An erased person's address is not stored. Only a keyed hash (HMAC-SHA-256 of the normalized
-- address, keyed from MANAGE_SECRET) remains here, so the address can never be mailed again.

CREATE TABLE suppression_hashes (
  email_hash TEXT PRIMARY KEY,
  reason     TEXT NOT NULL CHECK (reason IN ('failed','bounce','complaint','manual')),
  created_at TEXT NOT NULL
);

UPDATE instance SET schema_version = 19;
