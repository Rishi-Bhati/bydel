-- Bydel: multi-project schema (H1, design/06-schema.md).
-- Upgrades an existing single-project database without data loss by moving existing
-- subscribers, campaigns, outbox, settings, send counts and events into project 'default'.

-- ---------------------------------------------------------------------------
-- 1. Instance, connections, projects, hosts, senders, layouts, categories
-- ---------------------------------------------------------------------------

CREATE TABLE instance (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  public_url     TEXT NOT NULL,
  setup_done_at  TEXT,
  schema_version INTEGER NOT NULL
);

INSERT INTO instance (id, name, public_url, setup_done_at, schema_version)
VALUES (
  lower(hex(randomblob(16))),
  'Bydel',
  'https://example.com',
  NULL,
  2
);

CREATE TABLE connections (
  id                 TEXT PRIMARY KEY,
  adapter            TEXT NOT NULL,
  label              TEXT NOT NULL,
  settings           TEXT NOT NULL,
  secrets_enc        TEXT,
  max_per_minute     INTEGER NOT NULL,
  daily_cap          INTEGER,
  queue_high_water   INTEGER,
  webhook_secret_enc TEXT,
  status             TEXT NOT NULL DEFAULT 'unchecked'
                     CHECK (status IN ('unchecked','ok','error')),
  status_detail      TEXT,
  checked_at         TEXT,
  is_default         INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

INSERT INTO connections (
  id, adapter, label, settings, max_per_minute, daily_cap, status, is_default, created_at, updated_at
)
VALUES (
  'outbox-default',
  'outbox',
  'Outbox (local)',
  '{}',
  60,
  CAST(COALESCE((SELECT value FROM settings WHERE key = 'daily_send_limit'), '90') AS INTEGER),
  'ok',
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

CREATE TABLE projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active'
             CHECK (status IN ('active','paused','archived')),
  config     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO projects (id, name, status, config, created_at, updated_at)
VALUES (
  'default',
  COALESCE((SELECT value FROM settings WHERE key = 'from_name'), 'Bydel'),
  'active',
  json_object(
    'brand', json_object(
      'wordmark', COALESCE((SELECT value FROM settings WHERE key = 'from_name'), 'Bydel'),
      'accent', '#3a5aff',
      'logo_url', NULL,
      'site_url', 'https://example.com',
      'privacy_url', NULL,
      'footer_address', COALESCE((SELECT value FROM settings WHERE key = 'footer_address'), 'Example Ltd, City, Country')
    ),
    'defaults', json_object(
      'sender_id', 'default',
      'layout_id', 'default',
      'connection_id', NULL
    ),
    'channels', json('[
      {"id":"stable","label":"Stable releases","includes":[],"default":true},
      {"id":"beta","label":"Beta and stable","includes":["stable"],"beta":true}
    ]'),
    'platforms', json('["linux","windows","android"]'),
    'cors_origins', json('[]'),
    'public_signup', CASE
      WHEN COALESCE((SELECT value FROM settings WHERE key = 'public_signup'), 'on') = 'on' THEN json('true')
      ELSE json('false')
    END,
    'confirmation', json_object(
      'default', 'inherit',
      'website', 'inherit',
      'hosted_page', 'inherit',
      'app', 'inherit',
      'api', 'inherit',
      'attack_fallback', json('true')
    ),
    'daily_share', CAST(COALESCE((SELECT value FROM settings WHERE key = 'daily_send_limit'), '90') AS INTEGER),
    'unsubscribe_mailto', 'unsubscribe@example.com',
    'prompt_policy', json_object(
      'reask_after_days', 30,
      'max_asks', 2
    )
  ),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

CREATE TABLE project_hosts (
  host       TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  is_primary INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX project_hosts_project_idx ON project_hosts(project_id);

CREATE TABLE senders (
  project_id    TEXT NOT NULL REFERENCES projects(id),
  id            TEXT NOT NULL,
  label         TEXT NOT NULL,
  from_name     TEXT NOT NULL,
  from_address  TEXT NOT NULL,
  reply_to      TEXT,
  connection_id TEXT REFERENCES connections(id),
  route         TEXT,
  check_status  TEXT NOT NULL DEFAULT 'unchecked'
                CHECK (check_status IN ('unchecked','ok','rejected')),
  check_detail  TEXT,
  checked_at    TEXT,
  PRIMARY KEY (project_id, id)
);

INSERT INTO senders (
  project_id, id, label, from_name, from_address, reply_to, connection_id, check_status
)
VALUES (
  'default',
  'default',
  'Default',
  COALESCE((SELECT value FROM settings WHERE key = 'from_name'), 'Bydel'),
  COALESCE((SELECT value FROM settings WHERE key = 'from_address'), 'news@example.com'),
  COALESCE((SELECT value FROM settings WHERE key = 'reply_to'), 'hello@example.com'),
  NULL,
  'ok'
);

CREATE TABLE layouts (
  project_id TEXT NOT NULL REFERENCES projects(id),
  id         TEXT NOT NULL,
  name       TEXT NOT NULL,
  html       TEXT NOT NULL,
  text       TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);

INSERT INTO layouts (project_id, id, name, html, text, updated_at)
VALUES (
  'default',
  'default',
  'Default',
  '{{content}}<p>{{footer_address}}</p><p><a href="{{manage_url}}">Manage</a> · <a href="{{unsubscribe_url}}">Unsubscribe</a></p>',
  '{{content}}' || char(10) || char(10) || '{{footer_address}}' || char(10) || 'Manage: {{manage_url}}' || char(10) || 'Unsubscribe: {{unsubscribe_url}}',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

CREATE TABLE categories (
  project_id       TEXT NOT NULL REFERENCES projects(id),
  id               TEXT NOT NULL,
  type             TEXT NOT NULL CHECK (type IN ('system','topic','important','transactional')),
  label            TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  enabled          INTEGER NOT NULL DEFAULT 1,
  sender_id        TEXT,
  reply_to         TEXT,
  layout_id        TEXT,
  default_audience TEXT,
  daily_share      INTEGER,
  priority         TEXT NOT NULL DEFAULT 'normal'
                   CHECK (priority IN ('immediate','normal','bulk')),
  builtin          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, id)
);

INSERT INTO categories (project_id, id, type, label, description, enabled, default_audience, priority, builtin)
VALUES
  ('default', 'confirm',            'system', 'Confirmation',      'Double opt-in confirmation email', 1, NULL, 'immediate', 1),
  ('default', 'already_subscribed', 'system', 'Already subscribed','Sent when an active subscriber signs up again', 1, NULL, 'immediate', 1),
  ('default', 'welcome',            'system', 'Welcome',           'Welcome email after subscribing', 0, NULL, 'immediate', 1),
  ('default', 'preferences_saved',  'system', 'Preferences saved', 'Confirmation after changing preferences', 0, NULL, 'immediate', 1),
  ('default', 'unsubscribed',       'system', 'Unsubscribed',      'Confirmation after unsubscribing', 0, NULL, 'immediate', 1),
  ('default', 'test',               'system', 'Test',              'Test emails sent from the admin', 1, NULL, 'immediate', 1),
  ('default', 'updates',            'topic',  'Updates',           'Product and newsletter updates', 1, 'all', 'normal', 0);

CREATE TABLE templates (
  project_id  TEXT NOT NULL,
  category_id TEXT NOT NULL,
  subject     TEXT NOT NULL,
  preheader   TEXT NOT NULL DEFAULT '',
  body_md     TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (project_id, category_id)
);

CREATE TABLE page_texts (
  project_id TEXT NOT NULL,
  page       TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  PRIMARY KEY (project_id, page, key)
);

-- ---------------------------------------------------------------------------
-- 2. Delivery, suppressions, counts, instance defaults, config history
-- ---------------------------------------------------------------------------

CREATE TABLE messages (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  category_id     TEXT NOT NULL,
  campaign_id     TEXT,
  subscriber_id   TEXT,
  sender_id       TEXT NOT NULL,
  connection_id   TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  remote_id       TEXT,
  status          TEXT NOT NULL CHECK (status IN
                    ('pending','sending','handed','queued','sent','delivered','failed','bounced','complained','unknown','outbox')),
  error           TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX messages_remote_idx ON messages(connection_id, remote_id);
CREATE INDEX messages_project_idx ON messages(project_id, created_at);

CREATE TABLE delivery_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id TEXT NOT NULL,
  message_id    TEXT,
  type          TEXT NOT NULL CHECK (type IN ('sent','delivered','failed','bounced','complained','deferred')),
  detail        TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX delivery_events_message_idx ON delivery_events(message_id);

INSERT INTO delivery_events (connection_id, message_id, type, detail, created_at)
SELECT
  'outbox-default',
  NULL,
  CASE
    WHEN event IN ('email.delivered', 'delivered') THEN 'delivered'
    WHEN event IN ('email.bounced', 'bounced') THEN 'bounced'
    WHEN event IN ('email.complained', 'complained') THEN 'complained'
    WHEN event IN ('email.delivery_delayed', 'deferred') THEN 'deferred'
    WHEN event IN ('email.failed', 'failed') THEN 'failed'
    ELSE 'sent'
  END,
  json_object('legacy_event', event, 'provider_id', provider_id),
  created_at
FROM mail_events;

CREATE TABLE suppressions (
  email      TEXT PRIMARY KEY COLLATE NOCASE,
  reason     TEXT NOT NULL CHECK (reason IN ('failed','bounce','complaint','manual')),
  project_id TEXT,
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO suppressions (email, reason, project_id, created_at)
SELECT
  email,
  CASE WHEN status = 'complained' THEN 'complaint' ELSE 'bounce' END,
  'default',
  updated_at
FROM subscribers
WHERE status IN ('bounced', 'complained');

CREATE TABLE send_counts (
  day   TEXT NOT NULL,
  scope TEXT NOT NULL,
  sent  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, scope)
);

INSERT INTO send_counts (day, scope, sent)
SELECT day, '*', sent FROM send_days;

INSERT INTO send_counts (day, scope, sent)
SELECT day, 'default', sent FROM send_days;

CREATE TABLE instance_defaults (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO instance_defaults (key, value) VALUES
  ('daily_cap', COALESCE((SELECT value FROM settings WHERE key = 'daily_send_limit'), '90')),
  ('immediate_reserve', '20'),
  ('default_connection_id', 'outbox-default'),
  ('fallback_layout', 'default'),
  ('confirmation', 'on');

CREATE TABLE config_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  TEXT,
  entity      TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  before_json TEXT,
  after_json  TEXT,
  changed_at  TEXT NOT NULL
);
CREATE INDEX config_history_project_idx ON config_history(project_id, changed_at);

-- ---------------------------------------------------------------------------
-- 3. Upgrade existing project-scoped tables without data loss
-- ---------------------------------------------------------------------------

CREATE TABLE subscribers_new (
  project_id           TEXT NOT NULL REFERENCES projects(id),
  id                   TEXT NOT NULL,
  email                TEXT NOT NULL COLLATE NOCASE,
  name                 TEXT,
  status               TEXT NOT NULL CHECK (status IN ('pending','subscribed','unsubscribed','bounced','complained')),
  channel              TEXT NOT NULL,
  signup_build_channel TEXT NOT NULL,
  source               TEXT NOT NULL,
  signup_version       TEXT,
  confirm_hash         TEXT,
  confirm_expires_at   TEXT,
  confirmed_at         TEXT,
  unsubscribed_at      TEXT,
  consent_method       TEXT NOT NULL CHECK (consent_method IN ('double_opt_in','single_opt_in','imported','admin')),
  consent_source       TEXT NOT NULL,
  consent_at           TEXT,
  consent_text_version TEXT,
  last_seen_at         TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, email)
);

INSERT INTO subscribers_new (
  project_id, id, email, name, status, channel, signup_build_channel, source,
  signup_version, confirm_hash, confirm_expires_at, confirmed_at, unsubscribed_at,
  consent_method, consent_source, consent_at, consent_text_version,
  last_seen_at, created_at, updated_at
)
SELECT
  'default', id, email, name, status, channel, signup_build_channel, source,
  signup_version, confirm_hash, confirm_expires_at, confirmed_at, unsubscribed_at,
  'double_opt_in',
  CASE WHEN source = 'website' THEN 'website' ELSE 'app' END,
  confirmed_at,
  NULL,
  last_seen_at, created_at, updated_at
FROM subscribers;

CREATE TABLE subscriber_platforms_new (
  project_id         TEXT NOT NULL,
  subscriber_id      TEXT NOT NULL,
  platform           TEXT NOT NULL,
  last_version       TEXT,
  last_build_channel TEXT,
  last_seen_at       TEXT NOT NULL,
  PRIMARY KEY (project_id, subscriber_id, platform)
);

INSERT INTO subscriber_platforms_new (
  project_id, subscriber_id, platform, last_version, last_build_channel, last_seen_at
)
SELECT
  'default', subscriber_id, platform, last_version, last_build_channel, last_seen_at
FROM subscriber_platforms;

CREATE TABLE subscriber_topics (
  project_id    TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  category_id   TEXT NOT NULL,
  opted_out_at  TEXT NOT NULL,
  PRIMARY KEY (project_id, subscriber_id, category_id)
);

CREATE TABLE install_events_new (
  project_id    TEXT NOT NULL,
  install_id    TEXT NOT NULL,
  event         TEXT NOT NULL CHECK (event IN ('prompt_shown','deferred','never','settings_opened','subscribed')),
  platform      TEXT,
  version       TEXT,
  build_channel TEXT,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (project_id, install_id, event)
);

INSERT INTO install_events_new (
  project_id, install_id, event, platform, version, build_channel, created_at
)
SELECT
  'default', install_id, event, platform, version, build_channel, created_at
FROM install_events;

CREATE TABLE subscriber_installs_new (
  project_id    TEXT NOT NULL,
  install_id    TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  linked_at     TEXT NOT NULL,
  PRIMARY KEY (project_id, install_id)
);

INSERT INTO subscriber_installs_new (project_id, install_id, subscriber_id, linked_at)
SELECT 'default', install_id, subscriber_id, linked_at
FROM subscriber_installs;

CREATE TABLE campaigns_new (
  project_id   TEXT NOT NULL,
  id           TEXT NOT NULL,
  category_id  TEXT NOT NULL,
  layout_id    TEXT,
  subject      TEXT NOT NULL,
  preview      TEXT NOT NULL DEFAULT '',
  body_md      TEXT NOT NULL DEFAULT '',
  audience     TEXT NOT NULL DEFAULT 'all',
  platform     TEXT,
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','queued','sending','sent','cancelled')),
  total        INTEGER NOT NULL DEFAULT 0,
  sent_count   INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  queued_at    TEXT,
  sent_at      TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);

INSERT INTO campaigns_new (
  project_id, id, category_id, layout_id, subject, preview, body_md, audience,
  platform, status, total, sent_count, failed_count, queued_at, sent_at, created_at, updated_at
)
SELECT
  'default', id, 'updates', NULL, subject, preview, body_md, audience,
  platform, status, total, sent_count, failed_count, queued_at, sent_at, created_at, updated_at
FROM campaigns;

-- Preserve historical delivery details from old campaign_recipients into messages.
INSERT INTO messages (
  id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
  idempotency_key, remote_id, status, error, attempts, created_at, updated_at
)
SELECT
  'mig-' || campaign_id || '-' || subscriber_id,
  'default',
  'updates',
  campaign_id,
  subscriber_id,
  'default',
  'outbox-default',
  'bydel:migrated:default:updates:' || campaign_id || ':' || subscriber_id,
  provider_id,
  CASE
    WHEN status = 'sent' THEN 'sent'
    WHEN status = 'failed' THEN 'failed'
    ELSE 'pending'
  END,
  error,
  attempts,
  COALESCE(sent_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  COALESCE(sent_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
FROM campaign_recipients
WHERE provider_id IS NOT NULL OR error IS NOT NULL OR attempts > 0;

CREATE TABLE campaign_recipients_new (
  project_id    TEXT NOT NULL,
  campaign_id   TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  message_id    TEXT,
  status        TEXT NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','handed','sent','failed','skipped','unknown')),
  PRIMARY KEY (project_id, campaign_id, subscriber_id)
);

INSERT INTO campaign_recipients_new (project_id, campaign_id, subscriber_id, message_id, status)
SELECT
  'default',
  campaign_id,
  subscriber_id,
  CASE
    WHEN provider_id IS NOT NULL OR error IS NOT NULL OR attempts > 0
      THEN 'mig-' || campaign_id || '-' || subscriber_id
    ELSE NULL
  END,
  status
FROM campaign_recipients;

CREATE TABLE mail_outbox_new (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL,
  category_id  TEXT NOT NULL,
  to_address   TEXT NOT NULL,
  from_address TEXT NOT NULL,
  reply_to     TEXT,
  subject      TEXT NOT NULL,
  headers      TEXT NOT NULL,
  html         TEXT NOT NULL,
  text         TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

INSERT INTO mail_outbox_new (
  id, project_id, category_id, to_address, from_address, reply_to,
  subject, headers, html, text, created_at
)
SELECT
  id,
  'default',
  purpose,
  to_address,
  COALESCE((SELECT value FROM settings WHERE key = 'from_address'), 'news@example.com'),
  (SELECT value FROM settings WHERE key = 'reply_to'),
  subject,
  '{}',
  html,
  text,
  created_at
FROM mail_outbox;

-- Drop old single-project tables in child-first order, then rename new tables.
DROP TABLE campaign_recipients;
DROP TABLE campaigns;
DROP TABLE subscriber_platforms;
DROP TABLE subscriber_installs;
DROP TABLE install_events;
DROP TABLE subscribers;
DROP TABLE mail_outbox;
DROP TABLE send_days;
DROP TABLE mail_events;

ALTER TABLE subscribers_new RENAME TO subscribers;
ALTER TABLE subscriber_platforms_new RENAME TO subscriber_platforms;
ALTER TABLE install_events_new RENAME TO install_events;
ALTER TABLE subscriber_installs_new RENAME TO subscriber_installs;
ALTER TABLE campaigns_new RENAME TO campaigns;
ALTER TABLE campaign_recipients_new RENAME TO campaign_recipients;
ALTER TABLE mail_outbox_new RENAME TO mail_outbox;

-- ---------------------------------------------------------------------------
-- 4. Indexes
-- ---------------------------------------------------------------------------

CREATE INDEX subscribers_project_status_idx ON subscribers(project_id, status);
CREATE INDEX subscribers_project_channel_idx ON subscribers(project_id, channel);
CREATE INDEX subscribers_project_build_idx ON subscribers(project_id, signup_build_channel);
CREATE INDEX subscribers_project_created_idx ON subscribers(project_id, created_at);
CREATE INDEX install_events_project_event_idx ON install_events(project_id, event, created_at);
CREATE INDEX subscriber_installs_project_sub_idx ON subscriber_installs(project_id, subscriber_id);
CREATE INDEX campaigns_project_status_idx ON campaigns(project_id, status, created_at);
CREATE INDEX campaign_recipients_pending_idx ON campaign_recipients(project_id, campaign_id, status);
CREATE INDEX mail_outbox_project_created_idx ON mail_outbox(project_id, created_at);

-- ---------------------------------------------------------------------------
-- 5. Cross-project isolation triggers (rule 5.3)
-- ---------------------------------------------------------------------------

CREATE TRIGGER trg_categories_sender_ins
BEFORE INSERT ON categories
WHEN NEW.sender_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM senders WHERE project_id = NEW.project_id AND id = NEW.sender_id)
BEGIN
  SELECT RAISE(ABORT, 'category sender_id must belong to the same project');
END;

CREATE TRIGGER trg_categories_sender_upd
BEFORE UPDATE OF project_id, sender_id ON categories
WHEN NEW.sender_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM senders WHERE project_id = NEW.project_id AND id = NEW.sender_id)
BEGIN
  SELECT RAISE(ABORT, 'category sender_id must belong to the same project');
END;

CREATE TRIGGER trg_categories_layout_ins
BEFORE INSERT ON categories
WHEN NEW.layout_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM layouts WHERE project_id = NEW.project_id AND id = NEW.layout_id)
BEGIN
  SELECT RAISE(ABORT, 'category layout_id must belong to the same project');
END;

CREATE TRIGGER trg_categories_layout_upd
BEFORE UPDATE OF project_id, layout_id ON categories
WHEN NEW.layout_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM layouts WHERE project_id = NEW.project_id AND id = NEW.layout_id)
BEGIN
  SELECT RAISE(ABORT, 'category layout_id must belong to the same project');
END;

CREATE TRIGGER trg_campaigns_category_ins
BEFORE INSERT ON campaigns
WHEN NOT EXISTS (SELECT 1 FROM categories WHERE project_id = NEW.project_id AND id = NEW.category_id)
BEGIN
  SELECT RAISE(ABORT, 'campaign category_id must belong to the same project');
END;

CREATE TRIGGER trg_campaigns_category_upd
BEFORE UPDATE OF project_id, category_id ON campaigns
WHEN NOT EXISTS (SELECT 1 FROM categories WHERE project_id = NEW.project_id AND id = NEW.category_id)
BEGIN
  SELECT RAISE(ABORT, 'campaign category_id must belong to the same project');
END;

CREATE TRIGGER trg_campaigns_layout_ins
BEFORE INSERT ON campaigns
WHEN NEW.layout_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM layouts WHERE project_id = NEW.project_id AND id = NEW.layout_id)
BEGIN
  SELECT RAISE(ABORT, 'campaign layout_id must belong to the same project');
END;

CREATE TRIGGER trg_campaigns_layout_upd
BEFORE UPDATE OF project_id, layout_id ON campaigns
WHEN NEW.layout_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM layouts WHERE project_id = NEW.project_id AND id = NEW.layout_id)
BEGIN
  SELECT RAISE(ABORT, 'campaign layout_id must belong to the same project');
END;

CREATE TRIGGER trg_recipients_campaign_ins
BEFORE INSERT ON campaign_recipients
WHEN NOT EXISTS (SELECT 1 FROM campaigns WHERE project_id = NEW.project_id AND id = NEW.campaign_id)
BEGIN
  SELECT RAISE(ABORT, 'campaign_recipient campaign_id must belong to the same project');
END;

CREATE TRIGGER trg_recipients_campaign_upd
BEFORE UPDATE OF project_id, campaign_id ON campaign_recipients
WHEN NOT EXISTS (SELECT 1 FROM campaigns WHERE project_id = NEW.project_id AND id = NEW.campaign_id)
BEGIN
  SELECT RAISE(ABORT, 'campaign_recipient campaign_id must belong to the same project');
END;

CREATE TRIGGER trg_recipients_subscriber_ins
BEFORE INSERT ON campaign_recipients
WHEN NOT EXISTS (SELECT 1 FROM subscribers WHERE project_id = NEW.project_id AND id = NEW.subscriber_id)
BEGIN
  SELECT RAISE(ABORT, 'campaign_recipient subscriber_id must belong to the same project');
END;

CREATE TRIGGER trg_recipients_subscriber_upd
BEFORE UPDATE OF project_id, subscriber_id ON campaign_recipients
WHEN NOT EXISTS (SELECT 1 FROM subscribers WHERE project_id = NEW.project_id AND id = NEW.subscriber_id)
BEGIN
  SELECT RAISE(ABORT, 'campaign_recipient subscriber_id must belong to the same project');
END;

CREATE TRIGGER trg_sub_topics_subscriber_ins
BEFORE INSERT ON subscriber_topics
WHEN NOT EXISTS (SELECT 1 FROM subscribers WHERE project_id = NEW.project_id AND id = NEW.subscriber_id)
BEGIN
  SELECT RAISE(ABORT, 'subscriber_topics subscriber_id must belong to the same project');
END;

CREATE TRIGGER trg_sub_topics_category_ins
BEFORE INSERT ON subscriber_topics
WHEN NOT EXISTS (
  SELECT 1 FROM categories WHERE project_id = NEW.project_id AND id = NEW.category_id AND type = 'topic'
)
BEGIN
  SELECT RAISE(ABORT, 'subscriber_topics category_id must be a topic in the same project');
END;
