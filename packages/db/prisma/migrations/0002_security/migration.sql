-- 0002_security · database roles, tenant Row-Level Security, append-only tables
-- md_app:    the API's role. Subject to RLS (NOBYPASSRLS); sees only rows of the tenant set in app.tenant_id.
-- md_system: workers, auth lookups, webhook intake and Super Admin. BYPASSRLS; code paths using it are listed in
--            docs/security/SYSTEM-ROLE-USES.md and every query filters tenant_id explicitly.
-- Both roles are created NOLOGIN; infra/scripts/db-roles.sh grants LOGIN and passwords from secrets.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'md_app') THEN
    CREATE ROLE md_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'md_system') THEN
    CREATE ROLE md_system NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO md_app, md_system;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO md_app, md_system;
GRANT EXECUTE ON FUNCTION uuid_generate_v7() TO md_app, md_system;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO md_app, md_system;

-- Current tenant helper: NULL when unset, so policies fail closed.
CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
GRANT EXECUTE ON FUNCTION app_current_tenant() TO md_app, md_system;

-- Tenant isolation on every table that has a tenant_id column (templates handled separately below).
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_name = c.table_name AND tb.table_schema = c.table_schema
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND tb.table_type = 'BASE TABLE'
      AND c.table_name NOT IN ('templates')
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- tenants: a tenant sees only itself.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants USING (id = app_current_tenant()) WITH CHECK (id = app_current_tenant());

-- templates: DigiSol library masters (tenant_id NULL) are readable by every tenant; writes only to own templates.
ALTER TABLE templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE templates FORCE ROW LEVEL SECURITY;
CREATE POLICY templates_read ON templates FOR SELECT USING (tenant_id IS NULL OR tenant_id = app_current_tenant());
CREATE POLICY templates_insert ON templates FOR INSERT WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY templates_update ON templates FOR UPDATE USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY templates_delete ON templates FOR DELETE USING (tenant_id = app_current_tenant());

-- Global reference and platform tables: no tenant data. The app role may read reference data only.
REVOKE INSERT, UPDATE, DELETE ON roles, permissions, role_permissions, plans, platform_limits, feature_flags FROM md_app;
-- Inbound webhooks are written by md_system only.
REVOKE ALL ON webhooks_in FROM md_app;

-- Append-only: audit_log (everyone, including the owner), post_events and payment_events (app roles).
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log, post_events, payment_events FROM md_app, md_system;
