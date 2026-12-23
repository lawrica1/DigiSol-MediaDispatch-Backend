-- Reverses 0004_publishing (the 'held' enum value cannot be dropped in PostgreSQL; jobs in it are moved to failed_permanent).
DROP INDEX IF EXISTS "schedules_one_active_per_post";
ALTER TABLE "tenants" DROP COLUMN IF EXISTS "x_monthly_cap_usd";
ALTER TABLE "post_versions" DROP COLUMN IF EXISTS "cost_usd";
DROP INDEX IF EXISTS "publish_jobs_post_version_id_idx";
ALTER TABLE "publish_jobs" DROP COLUMN IF EXISTS "revision", DROP COLUMN IF EXISTS "first_attempt_at", DROP COLUMN IF EXISTS "pending";
UPDATE "publish_jobs" SET "status" = 'failed_permanent' WHERE "status" = 'held';
