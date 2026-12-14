-- Bydel: repair default layout plain-text body seeded by 0002 with literal '\n' instead of newlines.
-- Only updates rows that still hold the exact untouched seeded value; user-edited layouts are left alone.

UPDATE layouts
SET text = '{{content}}' || char(10) || char(10) || '{{footer_address}}' || char(10) || 'Manage: {{manage_url}}' || char(10) || 'Unsubscribe: {{unsubscribe_url}}',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE text = '{{content}}\n\n{{footer_address}}\nManage: {{manage_url}}\nUnsubscribe: {{unsubscribe_url}}';

UPDATE instance SET schema_version = 17;
