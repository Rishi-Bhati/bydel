-- Bydel: project API key permissions (I1, design/12-send-api.md 12.4, design/16-integration.md 16.7).
-- `permissions` is a JSON array: "send" (POST /{p}/v1/send for the listed categories) and
-- "subscribers" (the server-side /{p}/v1/subscribers/* endpoints). Existing keys keep exactly what
-- they were made for: sending.

ALTER TABLE project_api_keys ADD COLUMN permissions TEXT NOT NULL DEFAULT '["send"]';

UPDATE instance SET schema_version = 22;
