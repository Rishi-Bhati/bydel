-- Bydel: what each app install's latest sign-up amounts to (design/16-integration.md 16.8).
--
-- `/v1/status` and the public unsubscribe answer from this row, not from the address that was typed,
-- so an install learns the same about a new, pending, subscribed, unsubscribed or suppressed address.
-- One row per install; a new sign-up from the same install replaces it.
--
--   signup_id       names the sign-up. The signed `signup_token` the client keeps carries it.
--   subscriber_id   the subscriber this sign-up is about, when it may read or change it. Never exposed.
--   confirm_hash    hash of the confirmation link this sign-up sent.
--   confirm_shared  1 when somebody else's sign-up also relies on that link, so it cannot be withdrawn.
--   proven_at       the address's owner clicked that link, or the sign-up created a single opt-in
--                   subscription. Only then does the install see the live state and may unsubscribe.
--
-- Additive: nothing existing is read, changed or rewritten. Installs linked before this keep working
-- through `subscriber_installs`.

CREATE TABLE install_signups (
  project_id     TEXT NOT NULL,
  install_id     TEXT NOT NULL,
  signup_id      TEXT NOT NULL,
  next           TEXT NOT NULL CHECK (next IN ('check_email', 'done')),
  channel        TEXT NOT NULL,
  subscriber_id  TEXT,
  confirm_hash   TEXT,
  confirm_shared INTEGER NOT NULL DEFAULT 0,
  proven_at      TEXT,
  withdrawn_at   TEXT,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (project_id, install_id)
);

CREATE UNIQUE INDEX install_signups_signup_idx ON install_signups(project_id, signup_id);
CREATE INDEX install_signups_subscriber_idx ON install_signups(project_id, subscriber_id);
CREATE INDEX install_signups_unproven_idx ON install_signups(created_at) WHERE proven_at IS NULL;

UPDATE instance SET schema_version = 23;
