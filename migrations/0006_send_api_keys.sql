-- Bydel: project send API keys (H15, design/12-send-api.md).
-- Per-project API keys: hashed, labelled, and scoped to listed transactional categories.

CREATE TABLE project_api_keys (
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id           TEXT NOT NULL,
  label        TEXT NOT NULL,
  key_prefix   TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  categories   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT,
  PRIMARY KEY (project_id, id)
);

CREATE INDEX project_api_keys_project_idx ON project_api_keys(project_id, created_at DESC);
CREATE INDEX project_api_keys_hash_idx ON project_api_keys(project_id, key_hash);

UPDATE instance SET schema_version = 6;
