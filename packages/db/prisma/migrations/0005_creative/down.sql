-- Reverses 0005_creative.
DROP TABLE IF EXISTS "generation_charges";
DROP TABLE IF EXISTS "video_projects";
DROP TABLE IF EXISTS "render_jobs";
DROP TYPE IF EXISTS "RenderStatus";
ALTER TABLE "workspaces" DROP COLUMN IF EXISTS "video_budget_xaf";
DROP INDEX IF EXISTS "brand_kits_one_default";
DROP INDEX IF EXISTS "designs_workspace_updated_idx";
ALTER TABLE "designs" DROP COLUMN IF EXISTS "status", DROP COLUMN IF EXISTS "campaign", DROP COLUMN IF EXISTS "template_code";
DROP INDEX IF EXISTS "media_assets_rights_expire_idx";
DROP INDEX IF EXISTS "media_assets_deleted_idx";
DROP INDEX IF EXISTS "media_assets_workspace_created_idx";
ALTER TABLE "media_assets" DROP COLUMN IF EXISTS "design_id", DROP COLUMN IF EXISTS "c2pa", DROP COLUMN IF EXISTS "scan_detail",
  DROP COLUMN IF EXISTS "thumb_key", DROP COLUMN IF EXISTS "quarantine_key", DROP COLUMN IF EXISTS "original_name";
