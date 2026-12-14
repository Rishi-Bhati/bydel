-- Bydel: scheduled campaigns (migration 0018, design/07-delivery.md 9.1).
ALTER TABLE campaigns ADD COLUMN scheduled_at TEXT;

CREATE INDEX campaigns_due_idx ON campaigns(status, scheduled_at);
