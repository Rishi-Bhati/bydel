-- Bydel: security monitoring rollup (S5, design/17-security.md 17.3 "Monitoring").
-- public_request_log keeps only the last 50 requests per project for the live check (16.4), so the
-- monitoring screens need their own hourly counts: one row per project, hour, endpoint and result.
-- No addresses, IPs or tokens: only counts. Rows older than 90 days are deleted by the cron.

CREATE TABLE public_request_hourly (
  project_id TEXT NOT NULL REFERENCES projects(id),
  hour       TEXT NOT NULL,            -- 'YYYY-MM-DDTHH' (UTC)
  endpoint   TEXT NOT NULL,
  result     TEXT NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, hour, endpoint, result)
);
CREATE INDEX public_request_hourly_hour_idx ON public_request_hourly(hour);

UPDATE instance SET schema_version = 12;
