-- Reverses 0006_engage.
DROP TABLE IF EXISTS "ad_spend_entries";
DROP TABLE IF EXISTS "time_entries";
DROP TABLE IF EXISTS "client_contracts";
ALTER TABLE "notifications" DROP COLUMN IF EXISTS "workspace_id", DROP COLUMN IF EXISTS "event";
ALTER TABLE "users" DROP COLUMN IF EXISTS "quiet_hours";
DROP TABLE IF EXISTS "notification_prefs";
DROP INDEX IF EXISTS "metrics_workspace_time_idx";
ALTER TABLE "metrics" DROP COLUMN IF EXISTS "workspace_id";
DROP TABLE IF EXISTS "competitors";
ALTER TABLE "reports" DROP COLUMN IF EXISTS "locale", DROP COLUMN IF EXISTS "next_run_at";
DROP TABLE IF EXISTS "report_runs";
ALTER TABLE "saved_replies" DROP COLUMN IF EXISTS "kinds", DROP COLUMN IF EXISTS "shortcut";
ALTER TABLE "channels" DROP COLUMN IF EXISTS "inbox_sync";
DROP INDEX IF EXISTS "inbox_threads_assignee_idx";
ALTER TABLE "inbox_messages" DROP CONSTRAINT IF EXISTS "inbox_messages_status_check", DROP COLUMN IF EXISTS "error",
  DROP COLUMN IF EXISTS "author_external_id", DROP COLUMN IF EXISTS "cost_minor", DROP COLUMN IF EXISTS "template", DROP COLUMN IF EXISTS "status";
ALTER TABLE "inbox_threads" DROP CONSTRAINT IF EXISTS "inbox_threads_priority_check", DROP COLUMN IF EXISTS "unread",
  DROP COLUMN IF EXISTS "external_object_id", DROP COLUMN IF EXISTS "priority";
ALTER TABLE "approval_steps" DROP COLUMN IF EXISTS "guest_name";
DROP INDEX IF EXISTS "approvals_status_idx";
ALTER TABLE "approvals" DROP COLUMN IF EXISTS "workspace_id", DROP COLUMN IF EXISTS "reminded_at", DROP COLUMN IF EXISTS "due_at";
DROP TABLE IF EXISTS "recurring_posts";
DROP TABLE IF EXISTS "time_slots";
DROP TABLE IF EXISTS "calendar_events";
DROP TABLE IF EXISTS "ad_boosts";
DROP TYPE IF EXISTS "BoostStatus";
DROP INDEX IF EXISTS "master_posts_campaign_idx";
ALTER TABLE "campaigns" DROP CONSTRAINT IF EXISTS "campaigns_dates_check", DROP COLUMN IF EXISTS "channels",
  DROP COLUMN IF EXISTS "kpis", DROP COLUMN IF EXISTS "owner_id", DROP COLUMN IF EXISTS "description";
