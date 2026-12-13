-- Bydel: delivery core & email dashboard data (H3, design/21-email-dashboard.md section 21.9).

-- ---------------------------------------------------------------------------
-- 1. Extend messages with recipient/subject/timestamps and dashboard indexes
-- ---------------------------------------------------------------------------

ALTER TABLE messages ADD COLUMN to_address TEXT;
ALTER TABLE messages ADD COLUMN subject TEXT;
ALTER TABLE messages ADD COLUMN to_domain TEXT;
ALTER TABLE messages ADD COLUMN handed_at TEXT;
ALTER TABLE messages ADD COLUMN delivered_at TEXT;
ALTER TABLE messages ADD COLUMN last_event_at TEXT;

CREATE INDEX messages_project_created_id_idx ON messages(project_id, created_at DESC, id);
CREATE INDEX messages_status_created_idx ON messages(status, created_at);
CREATE INDEX messages_to_address_idx ON messages(to_address);
CREATE INDEX messages_to_domain_idx ON messages(to_domain);

-- ---------------------------------------------------------------------------
-- 2. Recreate delivery_events with project_id, event_id, bounce_kind,
--    and expanded event types (opened, clicked, unsubscribed)
-- ---------------------------------------------------------------------------

CREATE TABLE delivery_events_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id TEXT NOT NULL,
  project_id    TEXT,
  message_id    TEXT,
  event_id      TEXT,
  type          TEXT NOT NULL CHECK (type IN (
                  'sent','delivered','failed','bounced','complained','deferred',
                  'opened','clicked','unsubscribed'
                )),
  bounce_kind   TEXT CHECK (bounce_kind IS NULL OR bounce_kind IN ('hard','soft')),
  detail        TEXT,
  created_at    TEXT NOT NULL
);

INSERT INTO delivery_events_new (id, connection_id, project_id, message_id, event_id, type, bounce_kind, detail, created_at)
SELECT
  e.id,
  e.connection_id,
  m.project_id,
  e.message_id,
  NULL,
  e.type,
  NULL,
  e.detail,
  e.created_at
FROM delivery_events e
LEFT JOIN messages m ON m.id = e.message_id;

DROP TABLE delivery_events;
ALTER TABLE delivery_events_new RENAME TO delivery_events;

CREATE INDEX delivery_events_message_idx ON delivery_events(message_id);
CREATE INDEX delivery_events_project_created_idx ON delivery_events(project_id, created_at DESC);
CREATE UNIQUE INDEX delivery_events_conn_event_idx
  ON delivery_events(connection_id, event_id)
  WHERE event_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Hourly message_stats rollup (maintained in the same D1 batch as status changes)
-- ---------------------------------------------------------------------------

CREATE TABLE message_stats (
  bucket_hour   TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  category_id   TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  status        TEXT NOT NULL,
  count         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_hour, project_id, category_id, connection_id, status)
);

CREATE INDEX message_stats_project_bucket_idx ON message_stats(project_id, bucket_hour);

-- Backfill existing messages into message_stats so rollups start consistent.
INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count)
SELECT
  substr(created_at, 1, 13) || ':00:00Z',
  project_id,
  category_id,
  connection_id,
  status,
  COUNT(*)
FROM messages
GROUP BY substr(created_at, 1, 13) || ':00:00Z', project_id, category_id, connection_id, status;

-- ---------------------------------------------------------------------------
-- 4. Bounded latency samples (21.9)
-- ---------------------------------------------------------------------------

CREATE TABLE message_latency (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket_hour   TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('created_to_handed','handed_to_delivered','immediate_to_handed')),
  ms            INTEGER NOT NULL
);

CREATE INDEX message_latency_bucket_idx ON message_latency(bucket_hour, connection_id, kind);

-- ---------------------------------------------------------------------------
-- 5. Bump schema_version
-- ---------------------------------------------------------------------------

UPDATE instance SET schema_version = 3;
