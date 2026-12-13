-- Bydel: public API v1 logs (H2/C0, design/16-integration.md 16.4).
-- Adds per-project blocked-origin log and public request ring-buffer log.

CREATE TABLE blocked_origins (
  project_id TEXT NOT NULL REFERENCES projects(id),
  origin     TEXT NOT NULL,
  day        TEXT NOT NULL,
  count      INTEGER NOT NULL DEFAULT 1,
  last_seen  TEXT NOT NULL,
  PRIMARY KEY (project_id, origin, day)
);
CREATE INDEX blocked_origins_project_seen_idx ON blocked_origins(project_id, last_seen DESC);

CREATE TABLE public_request_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  endpoint   TEXT NOT NULL,
  platform   TEXT,
  version    TEXT,
  result     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX public_request_log_project_idx ON public_request_log(project_id, id DESC);

UPDATE instance SET schema_version = 3;
