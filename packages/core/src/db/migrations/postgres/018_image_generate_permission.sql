-- image_generate spends money with an external provider: restrict it to admins and
-- users with the Power User flag. Without a rule the user role would get it by default.
INSERT INTO tool_permissions (tenant_id, role, tool_pattern, permission)
SELECT t.id, 'user', 'image_generate', 'power_user'
FROM tenants t
WHERE NOT EXISTS (
  SELECT 1 FROM tool_permissions tp
  WHERE tp.tenant_id = t.id AND tp.role = 'user' AND tp.tool_pattern = 'image_generate'
)
ON CONFLICT DO NOTHING;
