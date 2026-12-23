-- 0008_admin · sub-phase 3.6: Security & Audit, Settings, Super Admin.

-- ───────────── Personal preferences (Settings › Language & Region) ─────────────
ALTER TABLE "users"
  ADD COLUMN "timezone" TEXT NOT NULL DEFAULT 'Africa/Douala',
  ADD COLUMN "date_format" TEXT NOT NULL DEFAULT 'dmy';
ALTER TABLE "users" ADD CONSTRAINT "users_date_format_check" CHECK ("date_format" IN ('dmy', 'mdy', 'ymd'));

-- ───────────── API keys and personal access tokens ─────────────
-- kind 'org' = organisation key (Security › API Keys); 'personal' = a person's token (Settings › Developer API).
ALTER TABLE "api_keys"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'org',
  ADD COLUMN "user_id" UUID,
  ADD COLUMN "last_used_ip" TEXT;
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_kind_check" CHECK ("kind" IN ('org', 'personal'));
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_personal_user_check" CHECK ("kind" = 'org' OR "user_id" IS NOT NULL);
CREATE INDEX "api_keys_user_idx" ON "api_keys" ("user_id") WHERE "user_id" IS NOT NULL;

-- ───────────── Outbound webhooks (Standard Webhooks v1) ─────────────
ALTER TABLE "webhooks_out"
  ADD COLUMN "description" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "failing_since" TIMESTAMPTZ(3),
  ADD COLUMN "disabled_reason" TEXT;

CREATE TABLE "webhook_deliveries" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "endpoint_id" UUID NOT NULL,
  "message_id" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "response_status" INTEGER,
  "response_snippet" TEXT,
  "error" TEXT,
  "duration_ms" INTEGER,
  "next_attempt_at" TIMESTAMPTZ(3),
  "delivered_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "webhook_deliveries_status_check" CHECK ("status" IN ('pending', 'delivered', 'failed', 'gave_up'))
);
CREATE INDEX "webhook_deliveries_endpoint_idx" ON "webhook_deliveries" ("endpoint_id", "created_at" DESC);
CREATE INDEX "webhook_deliveries_due_idx" ON "webhook_deliveries" ("next_attempt_at") WHERE "status" = 'failed';
CREATE UNIQUE INDEX "webhook_deliveries_msg_key" ON "webhook_deliveries" ("endpoint_id", "message_id");
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_endpoint_id_fkey" FOREIGN KEY ("endpoint_id") REFERENCES "webhooks_out"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ───────────── Data export and deletion (Law 2024/017) ─────────────
CREATE TABLE "data_requests" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "subject_type" TEXT NOT NULL,
  "subject_id" UUID,
  "subject_label" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "reason" TEXT NOT NULL DEFAULT '',
  "requested_by" UUID NOT NULL,
  "due_at" TIMESTAMPTZ(3) NOT NULL,
  "not_before" TIMESTAMPTZ(3),
  "result_key" TEXT,
  "result_expires_at" TIMESTAMPTZ(3),
  "summary" JSONB NOT NULL DEFAULT '{}',
  "certificate_key" TEXT,
  "certificate_sha256" TEXT,
  "error" TEXT,
  "completed_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "data_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "data_requests_kind_check" CHECK ("kind" IN ('export', 'deletion')),
  CONSTRAINT "data_requests_subject_check" CHECK ("subject_type" IN ('user', 'contact', 'tenant')),
  CONSTRAINT "data_requests_subject_id_check" CHECK ("subject_type" = 'tenant' OR "subject_id" IS NOT NULL),
  CONSTRAINT "data_requests_status_check" CHECK ("status" IN ('pending', 'cooling_off', 'processing', 'done', 'failed', 'cancelled'))
);
CREATE INDEX "data_requests_tenant_idx" ON "data_requests" ("tenant_id", "created_at" DESC);
CREATE INDEX "data_requests_open_idx" ON "data_requests" ("status", "not_before") WHERE "status" IN ('pending', 'cooling_off');
-- One open request of a kind per subject.
CREATE UNIQUE INDEX "data_requests_open_subject_key" ON "data_requests" ("tenant_id", "kind", "subject_type", COALESCE("subject_id", '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE "status" IN ('pending', 'cooling_off', 'processing');

-- ───────────── Read-only impersonation by DigiSol staff ─────────────
CREATE TABLE "impersonations" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "admin_user_id" UUID NOT NULL,
  "reason" TEXT NOT NULL,
  "session_id" UUID,
  "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "ended_at" TIMESTAMPTZ(3),
  CONSTRAINT "impersonations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "impersonations_window_check" CHECK ("expires_at" > "started_at" AND "expires_at" <= "started_at" + interval '30 minutes'),
  CONSTRAINT "impersonations_reason_check" CHECK (length(trim("reason")) >= 10)
);
CREATE INDEX "impersonations_tenant_idx" ON "impersonations" ("tenant_id", "started_at" DESC);
ALTER TABLE "sessions" ADD COLUMN "impersonation_id" UUID;

-- ───────────── Support tickets ─────────────
CREATE TABLE "support_tickets" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "number" SERIAL,
  "subject" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'question',
  "priority" TEXT NOT NULL DEFAULT 'normal',
  "status" TEXT NOT NULL DEFAULT 'open',
  "created_by" UUID NOT NULL,
  "assignee_id" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "closed_at" TIMESTAMPTZ(3),
  CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_tickets_category_check" CHECK ("category" IN ('question', 'problem', 'billing', 'data_request', 'other')),
  CONSTRAINT "support_tickets_priority_check" CHECK ("priority" IN ('low', 'normal', 'high', 'urgent')),
  CONSTRAINT "support_tickets_status_check" CHECK ("status" IN ('open', 'waiting_on_customer', 'waiting_on_digisol', 'closed'))
);
CREATE INDEX "support_tickets_tenant_idx" ON "support_tickets" ("tenant_id", "created_at" DESC);
CREATE INDEX "support_tickets_status_idx" ON "support_tickets" ("status", "updated_at" DESC);
CREATE UNIQUE INDEX "support_tickets_number_key" ON "support_tickets" ("number");

CREATE TABLE "support_messages" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "ticket_id" UUID NOT NULL,
  "author_id" UUID NOT NULL,
  "from_staff" BOOLEAN NOT NULL DEFAULT false,
  "body" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "support_messages_body_check" CHECK (length("body") BETWEEN 1 AND 10000)
);
CREATE INDEX "support_messages_ticket_idx" ON "support_messages" ("ticket_id", "created_at");
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ───────────── Platform app credentials (connectors) ─────────────
-- Platform-wide, sealed with the master key; only the platform role reads or writes them.
CREATE TABLE "platform_credentials" (
  "key" TEXT NOT NULL,
  "value_enc" BYTEA NOT NULL,
  "last4" TEXT NOT NULL,
  "updated_by" UUID,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_credentials_pkey" PRIMARY KEY ("key"),
  CONSTRAINT "platform_credentials_key_check" CHECK ("key" ~ '^[a-z0-9_]+\.[a-z0-9_]+$')
);
REVOKE ALL ON "platform_credentials" FROM md_app;

-- Feature flags: platform-wide rows (tenant_id NULL) are readable by every organisation, overrides only by their
-- own. Writes stay with the platform role (revoked from md_app in 0002).
DROP POLICY tenant_isolation ON "feature_flags";
CREATE POLICY feature_flags_read ON "feature_flags" FOR SELECT USING (tenant_id IS NULL OR tenant_id = app_current_tenant());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['webhook_deliveries', 'data_requests', 'impersonations', 'support_tickets', 'support_messages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
-- Impersonation records are written by the platform role only; a tenant may read its own (Security › Audit).
REVOKE INSERT, UPDATE, DELETE ON "impersonations" FROM md_app;
GRANT USAGE, SELECT ON SEQUENCE "support_tickets_number_seq" TO md_app, md_system;
