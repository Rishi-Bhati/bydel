-- Bydel: product-updates hook (design/22-cli-and-agents.md 22.5).
-- A release-post tool holding a draft-scoped Admin API token creates campaign drafts. The source URL
-- remembers where the post came from; the idempotency key makes a retried call return the same draft.
-- Both columns are nullable, and the unique index scopes keys to a project.

ALTER TABLE campaigns ADD COLUMN source_url TEXT;
ALTER TABLE campaigns ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX campaigns_project_idempotency_idx
  ON campaigns(project_id, idempotency_key);

UPDATE instance SET schema_version = 20;
