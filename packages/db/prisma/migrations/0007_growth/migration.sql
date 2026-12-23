-- 0007_growth · sub-phase 3.5: Billing (payments, invoices, credits), SMS, Audience & Geo, AI Hub, SEO & Discoverability.

-- ───────────── Billing ─────────────
ALTER TABLE "payments"
  ADD COLUMN "provider_data" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "attempts" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "review_reason" TEXT,
  ADD COLUMN "sandbox" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "payments" ADD CONSTRAINT "payments_amount_check" CHECK ("amount_minor" > 0);
CREATE INDEX "payments_open_idx" ON "payments" ("status", "updated_at") WHERE "status" IN ('initiated', 'pending');

ALTER TABLE "invoices"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'credits',
  ADD COLUMN "tax_rate" NUMERIC(5, 2) NOT NULL DEFAULT 0,
  ADD COLUMN "buyer" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "seller" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "sandbox" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "locale" TEXT NOT NULL DEFAULT 'en';
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_kind_check" CHECK ("kind" IN ('credits', 'subscription', 'manual'));
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_total_check" CHECK ("total_minor" = "subtotal_minor" + "tax_minor" AND "subtotal_minor" >= 0);
-- Invoice numbers come from one sequence for the whole platform (DigiSol is the seller); never reused.
CREATE SEQUENCE "invoice_number_seq" START 1;
GRANT USAGE, SELECT ON SEQUENCE "invoice_number_seq" TO md_app, md_system;

-- Credit packs: platform price list (reference data, like plans). sample = indicative prices, payable only in sandbox mode.
CREATE TABLE "credit_packs" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "code" TEXT NOT NULL,
  "kind" "CreditKind" NOT NULL,
  "credits" INTEGER NOT NULL,
  "prices" JSONB NOT NULL DEFAULT '{}',
  "sample" BOOLEAN NOT NULL DEFAULT true,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "sort" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "credit_packs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "credit_packs_credits_check" CHECK ("credits" > 0)
);
CREATE UNIQUE INDEX "credit_packs_code_key" ON "credit_packs" ("code");
REVOKE INSERT, UPDATE, DELETE ON "credit_packs" FROM md_app;

-- Saved mobile money numbers (cards are never stored: Stripe Checkout holds them).
CREATE TABLE "payment_methods" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "method" "PaymentMethod" NOT NULL,
  "label" TEXT NOT NULL,
  "phone_e164" TEXT NOT NULL,
  "is_default" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "payment_methods_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payment_methods_mobile_check" CHECK ("method" IN ('mtn_momo', 'orange_money') AND "phone_e164" ~ '^\+2376[0-9]{8}$')
);
CREATE UNIQUE INDEX "payment_methods_phone_key" ON "payment_methods" ("tenant_id", "phone_e164");
CREATE UNIQUE INDEX "payment_methods_default_key" ON "payment_methods" ("tenant_id") WHERE "is_default";

CREATE TABLE "billing_profiles" (
  "tenant_id" UUID NOT NULL,
  "legal_name" TEXT NOT NULL,
  "address" TEXT,
  "email" TEXT,
  "tax_id" TEXT,
  "locale" TEXT NOT NULL DEFAULT 'en',
  "low_balance_alerts" BOOLEAN NOT NULL DEFAULT true,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_by" UUID,
  CONSTRAINT "billing_profiles_pkey" PRIMARY KEY ("tenant_id")
);

-- The credit ledger and payment records are append-only for the app role.
REVOKE UPDATE, DELETE ON "ai_credits" FROM md_app;
REVOKE DELETE ON "payments", "invoices" FROM md_app;

-- ───────────── SMS ─────────────
CREATE TABLE "sms_broadcasts" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "list_id" UUID NOT NULL,
  "body" TEXT NOT NULL,
  "locale" TEXT NOT NULL DEFAULT 'fr',
  "status" TEXT NOT NULL DEFAULT 'queued',
  "counts" JSONB NOT NULL DEFAULT '{}',
  "credits" INTEGER NOT NULL DEFAULT 0,
  "scheduled_for" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "sms_broadcasts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "sms_broadcasts_status_check" CHECK ("status" IN ('queued', 'sending', 'done', 'cancelled', 'failed'))
);
CREATE INDEX "sms_broadcasts_ws_idx" ON "sms_broadcasts" ("tenant_id", "workspace_id", "created_at" DESC);

CREATE TABLE "sms_messages" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "broadcast_id" UUID,
  "contact_id" UUID,
  "to_e164" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'marketing',
  "status" TEXT NOT NULL DEFAULT 'queued',
  "provider" TEXT,
  "provider_ref" TEXT,
  "segments" INTEGER NOT NULL DEFAULT 1,
  "credits" INTEGER NOT NULL DEFAULT 0,
  "error" TEXT,
  "attempts" JSONB NOT NULL DEFAULT '[]',
  "scheduled_for" TIMESTAMPTZ(3),
  "sent_at" TIMESTAMPTZ(3),
  "delivered_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "sms_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "sms_messages_kind_check" CHECK ("kind" IN ('marketing', 'transactional')),
  CONSTRAINT "sms_messages_status_check" CHECK ("status" IN ('held', 'queued', 'sent', 'delivered', 'undelivered', 'failed', 'skipped'))
);
CREATE INDEX "sms_messages_ws_idx" ON "sms_messages" ("tenant_id", "workspace_id", "created_at" DESC);
CREATE INDEX "sms_messages_broadcast_idx" ON "sms_messages" ("broadcast_id");
CREATE UNIQUE INDEX "sms_messages_provider_ref_key" ON "sms_messages" ("provider", "provider_ref") WHERE "provider_ref" IS NOT NULL;
CREATE INDEX "sms_messages_held_idx" ON "sms_messages" ("scheduled_for") WHERE "status" = 'held';
CREATE INDEX "sms_messages_to_idx" ON "sms_messages" ("to_e164", "created_at" DESC);

-- ───────────── Audience & Geo ─────────────
CREATE TABLE "locations" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'branch',
  "address" TEXT NOT NULL,
  "city" TEXT,
  "region" TEXT,
  "lat" DOUBLE PRECISION,
  "lng" DOUBLE PRECISION,
  "phone_e164" TEXT,
  "hours" JSONB NOT NULL DEFAULT '{}',
  "place_id" TEXT,
  "public" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  "deleted_at" TIMESTAMPTZ(3),
  CONSTRAINT "locations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "locations_kind_check" CHECK ("kind" IN ('branch', 'store', 'venue', 'office')),
  CONSTRAINT "locations_coords_check" CHECK (("lat" IS NULL AND "lng" IS NULL) OR ("lat" BETWEEN -90 AND 90 AND "lng" BETWEEN -180 AND 180))
);
CREATE INDEX "locations_ws_idx" ON "locations" ("tenant_id", "workspace_id") WHERE "deleted_at" IS NULL;
ALTER TABLE "master_posts" ADD COLUMN "location_id" UUID;
CREATE INDEX "master_posts_location_idx" ON "master_posts" ("location_id") WHERE "location_id" IS NOT NULL;

CREATE TABLE "geo_targets" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "campaign_id" UUID NOT NULL,
  "regions" TEXT[] NOT NULL DEFAULT '{}',
  "cities" TEXT[] NOT NULL DEFAULT '{}',
  "location_id" UUID,
  "radius_km" INTEGER,
  "languages" TEXT[] NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "geo_targets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "geo_targets_radius_check" CHECK ("radius_km" IS NULL OR ("radius_km" BETWEEN 1 AND 500 AND "location_id" IS NOT NULL))
);
CREATE UNIQUE INDEX "geo_targets_campaign_key" ON "geo_targets" ("campaign_id");

-- ───────────── AI Hub ─────────────
ALTER TABLE "ai_requests"
  ADD COLUMN "input" JSONB,
  ADD COLUMN "output" JSONB,
  ADD COLUMN "issues" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "error" TEXT;
CREATE INDEX "ai_requests_ws_idx" ON "ai_requests" ("tenant_id", "workspace_id", "created_at" DESC);

-- Bring-your-own provider keys, sealed with the tenant data key (AES-256-GCM); only the last 4 characters are readable.
CREATE TABLE "ai_provider_keys" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "ciphertext" BYTEA NOT NULL,
  "iv" BYTEA NOT NULL,
  "auth_tag" BYTEA NOT NULL,
  "key_version" INTEGER NOT NULL DEFAULT 1,
  "last4" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  "revoked_at" TIMESTAMPTZ(3),
  CONSTRAINT "ai_provider_keys_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ai_provider_keys_active_key" ON "ai_provider_keys" ("tenant_id", "provider") WHERE "revoked_at" IS NULL;

CREATE TABLE "prompts" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID,
  "title" TEXT NOT NULL,
  "capability" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "language" TEXT NOT NULL DEFAULT 'en',
  "platform" TEXT,
  "tags" TEXT[] NOT NULL DEFAULT '{}',
  "uses" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  "deleted_at" TIMESTAMPTZ(3),
  CONSTRAINT "prompts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "prompts_capability_check" CHECK ("capability" IN ('copywriter', 'hashtags', 'translate', 'image', 'voice'))
);
CREATE INDEX "prompts_tenant_idx" ON "prompts" ("tenant_id", "workspace_id") WHERE "deleted_at" IS NULL;

-- AI Hub voice-over files are render jobs too.
ALTER TABLE "render_jobs" DROP CONSTRAINT "render_jobs_kind_check";
ALTER TABLE "render_jobs" ADD CONSTRAINT "render_jobs_kind_check" CHECK ("kind" IN ('design', 'video', 'ai_image', 'voice'));

-- ───────────── SEO & Discoverability ─────────────
CREATE TABLE "seo_sites" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "url" TEXT NOT NULL,
  "brand" TEXT NOT NULL,
  "competitors" TEXT[] NOT NULL DEFAULT '{}',
  "language" TEXT NOT NULL DEFAULT 'fr',
  "sample" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  "deleted_at" TIMESTAMPTZ(3),
  CONSTRAINT "seo_sites_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "seo_sites_ws_url_key" ON "seo_sites" ("workspace_id", "url") WHERE "deleted_at" IS NULL;

CREATE TABLE "seo_crawls" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'queued',
  "pages" INTEGER NOT NULL DEFAULT 0,
  "score" INTEGER,
  "summary" JSONB NOT NULL DEFAULT '{}',
  "page_speed" JSONB,
  "error" TEXT,
  "started_at" TIMESTAMPTZ(3),
  "finished_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "seo_crawls_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "seo_crawls_status_check" CHECK ("status" IN ('queued', 'running', 'done', 'failed'))
);
CREATE INDEX "seo_crawls_site_idx" ON "seo_crawls" ("site_id", "created_at" DESC);

CREATE TABLE "seo_issues" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "crawl_id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "severity" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "detail" TEXT,
  CONSTRAINT "seo_issues_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "seo_issues_severity_check" CHECK ("severity" IN ('error', 'warning', 'notice'))
);
CREATE INDEX "seo_issues_crawl_idx" ON "seo_issues" ("crawl_id", "severity");

CREATE TABLE "seo_keywords" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "keyword" TEXT NOT NULL,
  "language" TEXT NOT NULL DEFAULT 'fr',
  "volume" INTEGER,
  "competition" TEXT,
  "cpc_usd" NUMERIC(8, 2),
  "trend" JSONB NOT NULL DEFAULT '[]',
  "tracked" BOOLEAN NOT NULL DEFAULT false,
  "source" TEXT NOT NULL DEFAULT 'sandbox',
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "seo_keywords_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "seo_keywords_site_kw_key" ON "seo_keywords" ("site_id", "keyword", "language");

CREATE TABLE "seo_rankings" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "keyword_id" UUID NOT NULL,
  "checked_at" TIMESTAMPTZ(3) NOT NULL,
  "position" INTEGER,
  "url" TEXT,
  "source" TEXT NOT NULL DEFAULT 'sandbox',
  CONSTRAINT "seo_rankings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "seo_rankings_position_check" CHECK ("position" IS NULL OR "position" BETWEEN 1 AND 100)
);
CREATE INDEX "seo_rankings_kw_idx" ON "seo_rankings" ("keyword_id", "checked_at" DESC);

CREATE TABLE "seo_tasks" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "issue_code" TEXT,
  "url" TEXT,
  "status" TEXT NOT NULL DEFAULT 'open',
  "priority" TEXT NOT NULL DEFAULT 'medium',
  "assignee_id" UUID,
  "due_date" DATE,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "seo_tasks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "seo_tasks_status_check" CHECK ("status" IN ('open', 'in_progress', 'done', 'dismissed')),
  CONSTRAINT "seo_tasks_priority_check" CHECK ("priority" IN ('high', 'medium', 'low'))
);
CREATE INDEX "seo_tasks_site_idx" ON "seo_tasks" ("site_id", "status");
CREATE UNIQUE INDEX "seo_tasks_issue_key" ON "seo_tasks" ("site_id", "issue_code", "url") WHERE "issue_code" IS NOT NULL AND "status" IN ('open', 'in_progress');

CREATE TABLE "ai_visibility_checks" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "site_id" UUID NOT NULL,
  "question" TEXT NOT NULL,
  "language" TEXT NOT NULL DEFAULT 'fr',
  "answer" TEXT NOT NULL,
  "brand_position" INTEGER,
  "competitors" JSONB NOT NULL DEFAULT '[]',
  "provider" TEXT NOT NULL,
  "checked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "ai_visibility_checks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ai_visibility_site_idx" ON "ai_visibility_checks" ("site_id", "checked_at" DESC);

-- Foreign keys for the relations the application follows.
ALTER TABLE "sms_messages" ADD CONSTRAINT "sms_messages_broadcast_id_fkey" FOREIGN KEY ("broadcast_id") REFERENCES "sms_broadcasts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "seo_crawls" ADD CONSTRAINT "seo_crawls_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "seo_sites"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "seo_issues" ADD CONSTRAINT "seo_issues_crawl_id_fkey" FOREIGN KEY ("crawl_id") REFERENCES "seo_crawls"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "seo_keywords" ADD CONSTRAINT "seo_keywords_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "seo_sites"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "seo_rankings" ADD CONSTRAINT "seo_rankings_keyword_id_fkey" FOREIGN KEY ("keyword_id") REFERENCES "seo_keywords"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "seo_tasks" ADD CONSTRAINT "seo_tasks_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "seo_sites"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_visibility_checks" ADD CONSTRAINT "ai_visibility_checks_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "seo_sites"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_methods', 'billing_profiles', 'sms_broadcasts', 'sms_messages', 'locations', 'geo_targets',
                           'ai_provider_keys', 'prompts', 'seo_sites', 'seo_crawls', 'seo_issues', 'seo_keywords', 'seo_rankings',
                           'seo_tasks', 'ai_visibility_checks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
