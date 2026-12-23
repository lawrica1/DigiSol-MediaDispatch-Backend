-- 0005_creative · sub-phase 3.3 Creative Studio, Video Studio, Media Library, Brand Kits.

-- Media Library: direct-to-storage uploads land in quarantine/ until the worker scans and promotes them.
ALTER TABLE "media_assets"
  ADD COLUMN "original_name" TEXT,
  ADD COLUMN "quarantine_key" TEXT,
  ADD COLUMN "thumb_key" TEXT,
  ADD COLUMN "scan_detail" TEXT,
  ADD COLUMN "c2pa" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "design_id" UUID;
CREATE INDEX "media_assets_workspace_created_idx" ON "media_assets" ("workspace_id", "created_at" DESC);
CREATE INDEX "media_assets_deleted_idx" ON "media_assets" ("deleted_at") WHERE "deleted_at" IS NOT NULL;
CREATE INDEX "media_assets_rights_expire_idx" ON "media_assets" ("rights_expire_at") WHERE "rights_expire_at" IS NOT NULL;

-- Designs made from library masters.
ALTER TABLE "designs"
  ADD COLUMN "template_code" TEXT,
  ADD COLUMN "campaign" TEXT,
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'draft';
CREATE INDEX "designs_workspace_updated_idx" ON "designs" ("workspace_id", "updated_at" DESC);

-- One default brand kit per workspace (module rule).
CREATE UNIQUE INDEX "brand_kits_one_default" ON "brand_kits" ("workspace_id") WHERE "is_default" AND "deleted_at" IS NULL;

-- Monthly video budget per workspace in XAF (Video Studio rule: nothing renders above it). Billing (3.5) edits it.
ALTER TABLE "workspaces" ADD COLUMN "video_budget_xaf" INTEGER NOT NULL DEFAULT 50000;

-- Export & Resize and video renders.
CREATE TYPE "RenderStatus" AS ENUM ('queued', 'running', 'done', 'failed', 'blocked');
CREATE TABLE "render_jobs" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "design_id" UUID,
  "video_id" UUID,
  "kind" TEXT NOT NULL,
  "request" JSONB NOT NULL,
  "status" "RenderStatus" NOT NULL DEFAULT 'queued',
  "progress" INTEGER NOT NULL DEFAULT 0,
  "outputs" JSONB NOT NULL DEFAULT '[]',
  "checks" JSONB NOT NULL DEFAULT '[]',
  "error" JSONB,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  "finished_at" TIMESTAMPTZ(3),
  CONSTRAINT "render_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "render_jobs_kind_check" CHECK ("kind" IN ('design', 'video', 'ai_image')),
  CONSTRAINT "render_jobs_progress_check" CHECK ("progress" BETWEEN 0 AND 100)
);
CREATE INDEX "render_jobs_tenant_workspace_idx" ON "render_jobs" ("tenant_id", "workspace_id", "created_at" DESC);
CREATE INDEX "render_jobs_design_idx" ON "render_jobs" ("design_id");

-- Video Studio projects: brief, script and scenes, voice, music, captions, cost.
CREATE TABLE "video_projects" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "brief" JSONB NOT NULL,
  "script" JSONB NOT NULL DEFAULT '{"scenes":[]}',
  "settings" JSONB NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'draft',
  "spent_xaf" INTEGER NOT NULL DEFAULT 0,
  "checks" JSONB NOT NULL DEFAULT '[]',
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  "deleted_at" TIMESTAMPTZ(3),
  CONSTRAINT "video_projects_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "video_projects_tenant_workspace_idx" ON "video_projects" ("tenant_id", "workspace_id", "updated_at" DESC);

-- Every generation charge (scene, voice, AI image): the ledger the budget check sums.
CREATE TABLE "generation_charges" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "video_id" UUID,
  "kind" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "units" NUMERIC(12, 3) NOT NULL,
  "credits" INTEGER NOT NULL,
  "cost_xaf" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "generation_charges_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "generation_charges_month_idx" ON "generation_charges" ("workspace_id", "created_at");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['render_jobs', 'video_projects', 'generation_charges'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- The ledger is append-only for the app role.
REVOKE UPDATE, DELETE ON "generation_charges" FROM md_app;
