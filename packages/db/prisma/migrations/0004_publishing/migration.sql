-- 0004_publishing · sub-phase 3.2 Publishing core.
-- held: an attempt may have reached a platform that has no "already posted?" lookup (X, Telegram, TikTok,
-- WhatsApp). The job stops and a person confirms, so a retry can never double-post.
ALTER TYPE "JobStatus" ADD VALUE IF NOT EXISTS 'held';

ALTER TABLE "publish_jobs"
  ADD COLUMN "pending" JSONB,
  ADD COLUMN "first_attempt_at" TIMESTAMPTZ(3),
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
CREATE INDEX "publish_jobs_post_version_id_idx" ON "publish_jobs" ("post_version_id");

-- What a published version cost on pay-per-use platforms (X), for the monthly budget cap.
ALTER TABLE "post_versions" ADD COLUMN "cost_usd" DECIMAL(10, 4);

-- Tenant-wide monthly cap for X spend (SDD); Billing (3.5) edits it.
ALTER TABLE "tenants" ADD COLUMN "x_monthly_cap_usd" DECIMAL(10, 2) NOT NULL DEFAULT 25;

-- One active schedule per master post.
CREATE UNIQUE INDEX "schedules_one_active_per_post" ON "schedules" ("master_post_id") WHERE "active";
