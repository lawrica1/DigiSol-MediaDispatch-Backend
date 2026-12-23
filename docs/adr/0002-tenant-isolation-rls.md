# ADR 0002: Tenant isolation with PostgreSQL row-level security
Status: Accepted (3.1)

**Context.** Many organisations share one database. Internal (DigiSol) and Client workspaces must never see each other's data. An application bug must not be enough to leak data.
**Decision.** Every tenant table has `tenant_id`, `ENABLE` and `FORCE ROW LEVEL SECURITY`, and a policy on `app_current_tenant()`, which fails closed when unset. The API connects as `md_app` (NOBYPASSRLS) and sets `app.tenant_id` per transaction (`withTenant`). Pre-tenant work uses `md_system` (BYPASSRLS), listed in docs/security/SYSTEM-ROLE-USES.md and guarded by a test. Global template masters have `tenant_id NULL` and are read-only to tenants. `audit_log`, `post_events` and `payment_events` are append-only.
**Consequences.** Cross-tenant reads are blocked by the database even if a query forgets a filter (proved by `packages/db/test/rls.int.test.ts`). Every tenant query runs in a short transaction.
