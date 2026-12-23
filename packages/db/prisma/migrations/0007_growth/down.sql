-- Reverses 0007_growth.
DROP TABLE IF EXISTS "ai_visibility_checks";
DROP TABLE IF EXISTS "seo_tasks";
DROP TABLE IF EXISTS "seo_rankings";
DROP TABLE IF EXISTS "seo_keywords";
DROP TABLE IF EXISTS "seo_issues";
DROP TABLE IF EXISTS "seo_crawls";
DROP TABLE IF EXISTS "seo_sites";
ALTER TABLE "render_jobs" DROP CONSTRAINT IF EXISTS "render_jobs_kind_check";
DELETE FROM "render_jobs" WHERE "kind" = 'voice';
ALTER TABLE "render_jobs" ADD CONSTRAINT "render_jobs_kind_check" CHECK ("kind" IN ('design', 'video', 'ai_image'));
DROP TABLE IF EXISTS "prompts";
DROP TABLE IF EXISTS "ai_provider_keys";
DROP INDEX IF EXISTS "ai_requests_ws_idx";
ALTER TABLE "ai_requests" DROP COLUMN IF EXISTS "error", DROP COLUMN IF EXISTS "issues", DROP COLUMN IF EXISTS "output",
  DROP COLUMN IF EXISTS "input";
DROP TABLE IF EXISTS "geo_targets";
DROP INDEX IF EXISTS "master_posts_location_idx";
ALTER TABLE "master_posts" DROP COLUMN IF EXISTS "location_id";
DROP TABLE IF EXISTS "locations";
DROP TABLE IF EXISTS "sms_messages";
DROP TABLE IF EXISTS "sms_broadcasts";
GRANT UPDATE, DELETE ON "ai_credits" TO md_app;
GRANT DELETE ON "payments", "invoices" TO md_app;
DROP TABLE IF EXISTS "billing_profiles";
DROP TABLE IF EXISTS "payment_methods";
DROP TABLE IF EXISTS "credit_packs";
DROP SEQUENCE IF EXISTS "invoice_number_seq";
ALTER TABLE "invoices" DROP CONSTRAINT IF EXISTS "invoices_total_check", DROP CONSTRAINT IF EXISTS "invoices_kind_check",
  DROP COLUMN IF EXISTS "locale", DROP COLUMN IF EXISTS "sandbox", DROP COLUMN IF EXISTS "seller", DROP COLUMN IF EXISTS "buyer",
  DROP COLUMN IF EXISTS "tax_rate", DROP COLUMN IF EXISTS "kind";
DROP INDEX IF EXISTS "payments_open_idx";
ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "payments_amount_check", DROP COLUMN IF EXISTS "sandbox",
  DROP COLUMN IF EXISTS "review_reason", DROP COLUMN IF EXISTS "attempts", DROP COLUMN IF EXISTS "provider_data";
