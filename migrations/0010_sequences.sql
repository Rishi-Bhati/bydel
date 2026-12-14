-- Bydel: sequences engine (Q1/Q3, design/19-sequences.md).
-- Project-scoped automated email sequences, steps, enrollments, per-step stats, and per-person daily pacing.

CREATE TABLE sequences (
  project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id               TEXT NOT NULL,
  name             TEXT NOT NULL,
  trigger          TEXT NOT NULL CHECK (trigger IN ('confirmed','channel_changed','topic_on','platform_seen','manual')),
  trigger_filter   TEXT,
  exit_channels    TEXT,
  allow_reentry    INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','archived')),
  paused_at        TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);
CREATE INDEX sequences_project_trigger_idx ON sequences(project_id, status, trigger);

CREATE TABLE sequence_steps (
  project_id    TEXT NOT NULL,
  sequence_id   TEXT NOT NULL,
  position      INTEGER NOT NULL,
  delay_minutes INTEGER NOT NULL,
  category_id   TEXT NOT NULL,
  subject       TEXT NOT NULL,
  preheader     TEXT NOT NULL DEFAULT '',
  body_md       TEXT NOT NULL,
  conditions    TEXT,
  PRIMARY KEY (project_id, sequence_id, position),
  FOREIGN KEY (project_id, sequence_id) REFERENCES sequences(project_id, id) ON DELETE CASCADE
);

CREATE TABLE sequence_enrollments (
  project_id     TEXT NOT NULL,
  sequence_id    TEXT NOT NULL,
  subscriber_id  TEXT NOT NULL,
  run_number     INTEGER NOT NULL DEFAULT 1,
  current_step   INTEGER NOT NULL DEFAULT 0,
  last_sent_step INTEGER,
  next_due_at    TEXT,
  status         TEXT NOT NULL CHECK (status IN ('active','paused','finished','exited')),
  started_at     TEXT NOT NULL,
  ended_at       TEXT,
  end_reason     TEXT,
  PRIMARY KEY (project_id, sequence_id, subscriber_id),
  FOREIGN KEY (project_id, sequence_id) REFERENCES sequences(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, subscriber_id) REFERENCES subscribers(project_id, id) ON DELETE CASCADE
);
CREATE INDEX sequence_enrollments_due ON sequence_enrollments(status, next_due_at);
CREATE INDEX sequence_enrollments_sub ON sequence_enrollments(project_id, subscriber_id, status);

CREATE TABLE sequence_step_stats (
  project_id         TEXT NOT NULL,
  sequence_id        TEXT NOT NULL,
  position           INTEGER NOT NULL,
  sent_count         INTEGER NOT NULL DEFAULT 0,
  skipped_count      INTEGER NOT NULL DEFAULT 0,
  unsubscribed_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, sequence_id, position),
  FOREIGN KEY (project_id, sequence_id) REFERENCES sequences(project_id, id) ON DELETE CASCADE
);

CREATE TABLE sequence_pacing (
  project_id    TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  day           TEXT NOT NULL,
  sent_count    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, subscriber_id, day),
  FOREIGN KEY (project_id, subscriber_id) REFERENCES subscribers(project_id, id) ON DELETE CASCADE
);

UPDATE instance SET schema_version = 10;
