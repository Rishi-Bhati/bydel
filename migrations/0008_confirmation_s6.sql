-- Bydel: security S6 confirmation setting & re-confirm campaigns (design/11-email-config.md 11.5, design/17-security.md S6).
-- Adds project-scoped reconfirm_campaigns and reconfirm_recipients tables for single opt-in re-confirmation.

CREATE TABLE reconfirm_campaigns (
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id                 TEXT NOT NULL,
  subject            TEXT NOT NULL,
  body_md            TEXT NOT NULL,
  deadline_days      INTEGER NOT NULL DEFAULT 14,
  deadline_at        TEXT NOT NULL,
  auto_unsubscribe   INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL CHECK (status IN ('draft','sending','sent','completed','cancelled')),
  total              INTEGER NOT NULL DEFAULT 0,
  sent_count         INTEGER NOT NULL DEFAULT 0,
  confirmed_count    INTEGER NOT NULL DEFAULT 0,
  unsubscribed_count INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  completed_at       TEXT,
  PRIMARY KEY (project_id, id)
);
CREATE INDEX reconfirm_campaigns_project_status_idx ON reconfirm_campaigns(project_id, status);

CREATE TABLE reconfirm_recipients (
  project_id      TEXT NOT NULL,
  campaign_id     TEXT NOT NULL,
  subscriber_id   TEXT NOT NULL,
  email           TEXT NOT NULL,
  token_hash      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','sent','confirmed','unsubscribed','failed')),
  sent_at         TEXT,
  confirmed_at    TEXT,
  unsubscribed_at TEXT,
  PRIMARY KEY (project_id, campaign_id, subscriber_id),
  FOREIGN KEY (project_id, campaign_id) REFERENCES reconfirm_campaigns(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, subscriber_id) REFERENCES subscribers(project_id, id) ON DELETE CASCADE
);
CREATE INDEX reconfirm_recipients_project_status_idx ON reconfirm_recipients(project_id, campaign_id, status);
CREATE INDEX reconfirm_recipients_sub_idx ON reconfirm_recipients(project_id, subscriber_id);

UPDATE instance SET schema_version = 8;
