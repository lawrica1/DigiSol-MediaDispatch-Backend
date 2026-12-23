-- Reverses 0008_admin.
DROP POLICY IF EXISTS feature_flags_read ON "feature_flags";
CREATE POLICY tenant_isolation ON "feature_flags" USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
DROP TABLE IF EXISTS "platform_credentials";
DROP TABLE IF EXISTS "support_messages";
DROP TABLE IF EXISTS "support_tickets";
ALTER TABLE "sessions" DROP COLUMN IF EXISTS "impersonation_id";
DROP TABLE IF EXISTS "impersonations";
DROP TABLE IF EXISTS "data_requests";
DROP TABLE IF EXISTS "webhook_deliveries";
ALTER TABLE "webhooks_out" DROP COLUMN IF EXISTS "disabled_reason", DROP COLUMN IF EXISTS "failing_since",
  DROP COLUMN IF EXISTS "description";
DROP INDEX IF EXISTS "api_keys_user_idx";
ALTER TABLE "api_keys" DROP CONSTRAINT IF EXISTS "api_keys_personal_user_check", DROP CONSTRAINT IF EXISTS "api_keys_kind_check",
  DROP COLUMN IF EXISTS "last_used_ip", DROP COLUMN IF EXISTS "user_id", DROP COLUMN IF EXISTS "kind";
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_date_format_check", DROP COLUMN IF EXISTS "date_format",
  DROP COLUMN IF EXISTS "timezone";
