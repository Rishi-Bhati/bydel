-- Bydel: email dashboard data & API (H17, design/21-email-dashboard.md 21.9/21.10).
-- Retention deletion remains a cron job over these tables; rollups are kept.

CREATE INDEX messages_campaign_created_idx ON messages(campaign_id, created_at DESC);
CREATE INDEX delivery_events_created_idx ON delivery_events(created_at DESC);
CREATE INDEX messages_delivered_idx ON messages(delivered_at);

UPDATE instance SET schema_version = 9;
