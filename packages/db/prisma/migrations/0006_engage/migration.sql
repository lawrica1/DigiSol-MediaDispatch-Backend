-- 0006_engage · sub-phase 3.4: Campaigns (Boost & Paid Ads), Calendar, Approvals, Inbox, Analytics, Notifications, Clients.

-- Campaigns: brief, owner, KPIs.
ALTER TABLE "campaigns"
  ADD COLUMN "description" TEXT,
  ADD COLUMN "owner_id" UUID,
  ADD COLUMN "kpis" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "channels" TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_dates_check" CHECK ("end_date" >= "start_date");
CREATE INDEX "master_posts_campaign_idx" ON "master_posts" ("campaign_id") WHERE "campaign_id" IS NOT NULL;

-- Boost & Paid Ads: every spend needs two different people (requester never approves).
CREATE TYPE "BoostStatus" AS ENUM ('draft', 'pending_approval', 'approved', 'rejected', 'running', 'paused', 'completed', 'failed', 'cancelled');
CREATE TABLE "ad_boosts" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "campaign_id" UUID,
  "post_version_id" UUID NOT NULL,
  "channel_id" UUID NOT NULL,
  "objective" TEXT NOT NULL,
  "budget_minor" BIGINT NOT NULL,
  "currency" CHAR(3) NOT NULL DEFAULT 'XAF',
  "start_at" TIMESTAMPTZ(3) NOT NULL,
  "end_at" TIMESTAMPTZ(3) NOT NULL,
  "audience" JSONB NOT NULL DEFAULT '{}',
  "status" "BoostStatus" NOT NULL DEFAULT 'draft',
  "requested_by" UUID NOT NULL,
  "requested_at" TIMESTAMPTZ(3),
  "approved_by" UUID,
  "approved_at" TIMESTAMPTZ(3),
  "decision_note" TEXT,
  "external" JSONB NOT NULL DEFAULT '{}',
  "spend_minor" BIGINT NOT NULL DEFAULT 0,
  "results" JSONB NOT NULL DEFAULT '{}',
  "error" JSONB,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "ad_boosts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ad_boosts_budget_check" CHECK ("budget_minor" > 0),
  CONSTRAINT "ad_boosts_dates_check" CHECK ("end_at" > "start_at"),
  CONSTRAINT "ad_boosts_two_person_check" CHECK ("approved_by" IS NULL OR "approved_by" <> "requested_by")
);
CREATE INDEX "ad_boosts_workspace_idx" ON "ad_boosts" ("tenant_id", "workspace_id", "created_at" DESC);
CREATE INDEX "ad_boosts_campaign_idx" ON "ad_boosts" ("campaign_id");

-- Calendar: holidays and events. Rows with no tenant are the shared country tables (read-only for tenants).
CREATE TABLE "calendar_events" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID,
  "workspace_id" UUID,
  "country" CHAR(2),
  "date" DATE NOT NULL,
  "name_en" TEXT NOT NULL,
  "name_fr" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'event',
  "estimated" BOOLEAN NOT NULL DEFAULT false,
  "confirmed_by" UUID,
  "confirmed_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "calendar_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "calendar_events_kind_check" CHECK ("kind" IN ('holiday', 'observance', 'event'))
);
CREATE UNIQUE INDEX "calendar_events_country_uniq" ON "calendar_events" ("country", "date", "name_en") WHERE "tenant_id" IS NULL;
CREATE INDEX "calendar_events_tenant_date_idx" ON "calendar_events" ("tenant_id", "date");

-- Queue time slots per channel (minutes after midnight, workspace time zone) and recurring posts.
CREATE TABLE "time_slots" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "channel_id" UUID NOT NULL,
  "weekday" SMALLINT NOT NULL,
  "minute" SMALLINT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "time_slots_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "time_slots_weekday_check" CHECK ("weekday" BETWEEN 0 AND 6),
  CONSTRAINT "time_slots_minute_check" CHECK ("minute" BETWEEN 0 AND 1439)
);
CREATE UNIQUE INDEX "time_slots_uniq" ON "time_slots" ("channel_id", "weekday", "minute");
CREATE INDEX "time_slots_workspace_idx" ON "time_slots" ("tenant_id", "workspace_id");

CREATE TABLE "recurring_posts" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "master_post_id" UUID NOT NULL,
  "rule" JSONB NOT NULL,
  "next_run_at" TIMESTAMPTZ(3),
  "last_run_at" TIMESTAMPTZ(3),
  "runs" INTEGER NOT NULL DEFAULT 0,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "recurring_posts_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "recurring_posts_due_idx" ON "recurring_posts" ("next_run_at") WHERE "active";

-- Approvals: due dates and reminders.
ALTER TABLE "approvals" ADD COLUMN "due_at" TIMESTAMPTZ(3), ADD COLUMN "reminded_at" TIMESTAMPTZ(3), ADD COLUMN "workspace_id" UUID;
CREATE INDEX "approvals_status_idx" ON "approvals" ("tenant_id", "status", "due_at");
ALTER TABLE "approval_steps" ADD COLUMN "guest_name" TEXT;

-- Unified Inbox: message kind, delivery state, template and cost (WhatsApp), priority.
ALTER TABLE "inbox_threads"
  ADD COLUMN "priority" TEXT NOT NULL DEFAULT 'normal',
  ADD COLUMN "external_object_id" TEXT,
  ADD COLUMN "unread" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "inbox_threads_priority_check" CHECK ("priority" IN ('low', 'normal', 'high', 'urgent'));
ALTER TABLE "inbox_messages"
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'received',
  ADD COLUMN "template" TEXT,
  ADD COLUMN "cost_minor" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "error" JSONB,
  ADD COLUMN "author_external_id" TEXT,
  ADD CONSTRAINT "inbox_messages_status_check" CHECK ("status" IN ('received', 'queued', 'sent', 'delivered', 'read', 'failed'));
CREATE INDEX "inbox_threads_assignee_idx" ON "inbox_threads" ("assignee_id", "status");
ALTER TABLE "channels" ADD COLUMN "inbox_sync" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "saved_replies" ADD COLUMN "shortcut" TEXT, ADD COLUMN "kinds" TEXT[] NOT NULL DEFAULT '{}';

-- Analytics: report runs (files kept in storage) and competitors watched.
CREATE TABLE "report_runs" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "report_id" UUID,
  "format" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'queued',
  "storage_key" TEXT,
  "size_bytes" INTEGER,
  "error" JSONB,
  "trigger" TEXT NOT NULL DEFAULT 'manual',
  -- one-off runs carry their own definition and file name; saved reports read theirs from "reports"
  "definition" JSONB,
  "name" TEXT,
  "locale" TEXT NOT NULL DEFAULT 'en',
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  "finished_at" TIMESTAMPTZ(3),
  CONSTRAINT "report_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "report_runs_format_check" CHECK ("format" IN ('pdf', 'xlsx', 'csv')),
  CONSTRAINT "report_runs_status_check" CHECK ("status" IN ('queued', 'running', 'done', 'failed'))
);
CREATE INDEX "report_runs_workspace_idx" ON "report_runs" ("tenant_id", "workspace_id", "created_at" DESC);
ALTER TABLE "reports" ADD COLUMN "next_run_at" TIMESTAMPTZ(3), ADD COLUMN "locale" TEXT NOT NULL DEFAULT 'en';

CREATE TABLE "competitors" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "handles" JSONB NOT NULL DEFAULT '{}',
  "snapshots" JSONB NOT NULL DEFAULT '[]',
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  "deleted_at" TIMESTAMPTZ(3),
  CONSTRAINT "competitors_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "competitors_workspace_idx" ON "competitors" ("tenant_id", "workspace_id");

-- Metrics: workspace column for fast filters.
ALTER TABLE "metrics" ADD COLUMN "workspace_id" UUID;
CREATE INDEX "metrics_workspace_time_idx" ON "metrics" ("tenant_id", "workspace_id", "time" DESC);

-- Notifications: per-person preferences (channels, quiet hours, digest).
CREATE TABLE "notification_prefs" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "event" TEXT NOT NULL,
  "channels" TEXT[] NOT NULL DEFAULT '{in_app}',
  "digest" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "notification_prefs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "notification_prefs_uniq" ON "notification_prefs" ("tenant_id", "user_id", "event");
ALTER TABLE "users" ADD COLUMN "quiet_hours" JSONB;
ALTER TABLE "notifications" ADD COLUMN "event" TEXT, ADD COLUMN "workspace_id" UUID;

-- Clients & Portfolio (client workspaces): contracts, time and ad spend.
CREATE TABLE "client_contracts" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "start_date" DATE NOT NULL,
  "end_date" DATE,
  "retainer_minor" BIGINT NOT NULL DEFAULT 0,
  "currency" CHAR(3) NOT NULL DEFAULT 'XAF',
  "cycle" TEXT NOT NULL DEFAULT 'monthly',
  "hours_included" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'active',
  "notes" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "client_contracts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "client_contracts_cycle_check" CHECK ("cycle" IN ('monthly', 'quarterly', 'one_off')),
  CONSTRAINT "client_contracts_status_check" CHECK ("status" IN ('draft', 'active', 'paused', 'ended')),
  CONSTRAINT "client_contracts_dates_check" CHECK ("end_date" IS NULL OR "end_date" >= "start_date")
);
CREATE INDEX "client_contracts_workspace_idx" ON "client_contracts" ("tenant_id", "workspace_id");

CREATE TABLE "time_entries" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "date" DATE NOT NULL,
  "minutes" INTEGER NOT NULL,
  "activity" TEXT NOT NULL,
  "campaign_id" UUID,
  "billable" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "time_entries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "time_entries_minutes_check" CHECK ("minutes" BETWEEN 1 AND 1440)
);
CREATE INDEX "time_entries_workspace_idx" ON "time_entries" ("tenant_id", "workspace_id", "date");

CREATE TABLE "ad_spend_entries" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "date" DATE NOT NULL,
  "platform" TEXT NOT NULL,
  "amount_minor" BIGINT NOT NULL,
  "currency" CHAR(3) NOT NULL DEFAULT 'XAF',
  "campaign_id" UUID,
  "boost_id" UUID,
  "source" TEXT NOT NULL DEFAULT 'manual',
  "note" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "created_by" UUID,
  CONSTRAINT "ad_spend_entries_pkey" PRIMARY KEY ("id"),
  -- append-only: a correction is a negative entry, which must say why
  CONSTRAINT "ad_spend_entries_amount_check" CHECK ("amount_minor" <> 0 AND ("amount_minor" > 0 OR length(coalesce("note", '')) > 0)),
  CONSTRAINT "ad_spend_entries_source_check" CHECK ("source" IN ('manual', 'api'))
);
CREATE INDEX "ad_spend_entries_workspace_idx" ON "ad_spend_entries" ("tenant_id", "workspace_id", "date");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ad_boosts', 'time_slots', 'recurring_posts', 'report_runs', 'competitors', 'notification_prefs',
                           'client_contracts', 'time_entries', 'ad_spend_entries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- Shared country holidays are readable by every tenant and writable only by the system role.
ALTER TABLE "calendar_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "calendar_events" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON "calendar_events" FOR SELECT USING ("tenant_id" IS NULL OR "tenant_id" = app_current_tenant());
CREATE POLICY tenant_write ON "calendar_events" FOR ALL USING ("tenant_id" = app_current_tenant()) WITH CHECK ("tenant_id" = app_current_tenant());

-- Ad spend is a ledger: append-only for the app role.
REVOKE UPDATE, DELETE ON "ad_spend_entries" FROM md_app;

-- Daily roll-ups use time_bucket() queries under row security. TimescaleDB refuses continuous aggregates on tables with
-- row security, and a roll-up outside RLS could mix tenants, so none is created (research D7).
