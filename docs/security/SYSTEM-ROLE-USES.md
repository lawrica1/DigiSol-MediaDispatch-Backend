# Register of `md_system` (BYPASSRLS) uses

**Status:** v1.0, sub-phase 3.1. **Owner:** Office of the CVO (security review at every gate).
**Enforced by:** `apps/api/src/lib/system-role.test.ts` fails when code uses the system connection from a file or on a table not listed here.

## Why a second database role exists

Tenant data is protected by PostgreSQL row-level security. The API's normal connection (`md_app`, `NOBYPASSRLS`) can only see rows of the
organisation set with `withTenant()` for that transaction; tables use `FORCE ROW LEVEL SECURITY`, so even the table owner is filtered.

Some work happens **before** a tenant is known (who is this email? is this session alive?) or is **platform-wide** by nature. That work uses
`md_system` (`BYPASSRLS`). Because it can read every tenant, every use is listed below and every query filters by an explicit key.

| File | Tables | Why there is no tenant yet, or why it is platform-wide | Key that scopes each query |
|---|---|---|---|
| `services/auth.ts` | users, sessions, auth_tokens, recovery_codes, webauthn_credentials, memberships, (sign-up transaction: tenants, workspaces, memberships, tenant_keys) | Sign-in, sign-up, MFA, refresh, reset and magic links run before a tenant is chosen. Sign-up creates the tenant. | user id or email hash; session id or token hash; new tenant id inside the transaction |
| `services/webauthn.ts` | users, sessions, webauthn_credentials | Security-key registration and sign-in belong to the user, not a tenant. | user id, session id, credential id |
| `services/oauth.ts` | users, oauth_identities | Social sign-in matches a provider subject to a user before any tenant. | provider + subject, verified email |
| `services/team.ts` | invitations, users, sessions | Accepting an invitation and signing up from one happen before membership exists; "my devices" lists the user's own sessions across tenants. 3.7: removing someone's last membership revokes their sessions in that organisation (sessions are not tenant-filtered by RLS). | invitation token hash; user id; user id + tenant id |
| `services/approvals.ts` (3.4) | approval_steps (read id and tenant id by `review_token_hash`) | A client opens a review link without an account; the token names no tenant. Everything after the lookup runs under `withTenant()`. | sha-256 hash of the review token (unique) |
| `services/audit.ts` | audit_log (insert only) | Sign-in events have no tenant yet or span tenants. The table is append-only (trigger rejects UPDATE/DELETE). | tenant id when known, else null |
| `http/middleware/core.ts` | sessions, impersonations (3.6: read expiry and end time) | Checks on every request that the session is not revoked, and that a Super Admin impersonation behind it has not ended or expired. | session id from the signed token; impersonation id from that session |
| `http/middleware/admin.ts` (3.6) | api_keys (find by public prefix; touch last used), memberships (is the owner of a personal token still a member), tenants (status: active, read-only, suspended, closed; cached 10 s) | An API key arrives before the organisation is known; the key is then compared in constant time with its stored hash. Organisation status is enforced on every scoped request. | key prefix; user id + tenant id from the key; tenant id from the token |
| `services/security.ts` (3.6) | audit_log (sign-in and threat actions), memberships, users (name and email), tenants (name) | Failed sign-ins are recorded before an organisation is known, so Login Activity matches them by the organisation's current members. Read-only. | tenant id, or actor id in the tenant's member list, + a fixed list of actions |
| `services/admin.ts` (3.6, Super Admin only) | tenants, impersonations, sessions, users, plans, credit_packs, platform_credentials, feature_flags, support_tickets, support_messages; `SELECT 1` | The Super Admin console is platform-wide by definition. Every route is behind the admin guard (platform admin, hardware-key session, DigiSol network) and every change is audited as `super_admin`. | primary keys from the request; lists are capped (200) |
| `routes/auth.ts` | users (read by email) | `GET /api/auth/dev-login` signs in as `DEV_AUTO_LOGIN_EMAIL` before any tenant is chosen. The route exists only when that variable is set and `NODE_ENV` is not `production`. | normalised email from the environment |
| `routes/team.ts` | users, memberships, tenants (3.6: name of the organisation being viewed during an impersonation); `SELECT 1` | `/api/me` lists the organisations a user belongs to (to switch between them); `/api/readyz` checks the database. | user id; tenant id from the token |
| `routes/webhooks.ts` | webhooks_in (insert only, `ON CONFLICT DO NOTHING`) | Platform webhooks arrive before we know the tenant; only events with a valid signature are stored. 3.5 adds payment callbacks (Campay, Fapshi, Stripe) and SMS delivery reports and replies (Twilio, Africa's Talking) to the same insert. | provider + event id |
| `server.ts` | platform_credentials (3.6: read sealed values at start and every 5 minutes) | Connector app credentials set in the console take precedence over the environment. Values open only with the master key. | none (platform-wide table of at most 16 rows) |

### Worker (`apps/worker`, 3.2)

The worker connects as `md_system` for maintenance only; publishing itself runs each job with `withTenant()` on `md_app`.
Enforced by `apps/worker/src/system-role.test.ts`.

| File | Tables | Why | Key that scopes each query |
|---|---|---|---|
| `maintenance.ts` | publish_jobs (stale `running` rows, due `pending` rows: id, tenant id, next run), channels (ids and tenant ids due for token refresh or health check) | Recovery and schedulers span all tenants by nature; each found row is then handled inside `withTenant()` for its own tenant. | status + time window; ids returned are re-read under RLS |
| `maintenance.ts` (`purgeTrash`, 3.3) | media_assets (read id, tenant id and storage keys of rows trashed more than 30 days ago, or refused uploads older than a day) | The daily trash purge spans all tenants; each row is deleted inside `withTenant()` for its own tenant after its files are removed from storage. | deleted_at or scan status + time window; ids re-used under RLS |
| `webhooks.ts` | webhooks_in (read, mark processed), channels (set `permission_missing`; 3.4: read id, tenant id and workspace id of the WhatsApp channel that owns the receiving number) | A platform tells us a permission was removed, or a WhatsApp message arrived; the event names the platform account, not our tenant. The message itself is filed inside `withTenant()` on `md_app`. | webhook id; platform account id |
| `engage-scan.ts` (3.4) | channels + channel_tokens (ids of connected channels to sync), recurring_posts, approvals, inbox_threads, reports, ad_boosts (ids and tenant ids of rows due), notification_deliveries (tenant id and recipient of held emails) | Inbox and insights sync, recurring posts, approval reminders, SLA alerts, scheduled reports, boost pacing and the email digest are schedulers across all tenants; each found row is handled in `engage.ts` inside `withTenant()` for its own tenant. | status + time window, or held status; ids re-read under RLS |
| `admin.ts` (3.6) | webhook_deliveries (id, tenant id, attempts of `failed` rows more than 5 minutes overdue), data_requests (id and tenant id of `pending`/`cooling_off` rows that are due) | Safety net every 10 minutes in case Redis lost a delayed job; each item then runs inside `withTenant()` for its own organisation. Data-request completion reads the finished row by id to send its webhook. | status + time, limit 500 / 100; request id |
| `main.ts` | platform_credentials (3.6, as in the API), audit_log (3.6: insert `data.*_completed` events as `system`) | Connector credentials; audit entries for finished exports and deletions. | n/a; insert only |

### Shared growth logic (`packages/growth`, 3.5)

Used by the API (webhook intake) and by the worker (callbacks, schedulers). Each lookup returns only ids and tenant ids; the work on each row then runs inside `withTenant()` on `md_app`.
Enforced by `packages/growth/test/system-role.test.ts`.

| File | Tables | Why | Key that scopes each query |
|---|---|---|---|
| `billing.ts` (`locate`) | payments (read id and tenant id) | A Campay, Fapshi or Stripe callback names our payment id or the provider's reference, not the tenant. Only verified callbacks reach this point. | payment id + provider, or provider + external reference |
| `billing.ts` (`reconcilePayments`) | payments (read open rows: id, tenant id, provider, status, reference, times) | The reconciliation sweep checks unfinished payments for every organisation because Fapshi does not retry its webhook. Each payment is then refreshed and settled inside `withTenant()`. | status `initiated`/`pending`, not held for review, oldest first, limit 100 |
| `sms.ts` (`applyDeliveryReport`) | sms_messages (read id, tenant id, broadcast id) | A delivery report names only the provider's message id. | provider + provider reference |
| `sms.ts` (`handleInboundSms`) | consents (set `revoked` for SMS), contacts (match by number) | STOP/ARRET from a number must stop every organisation's messages to it: one shared sender serves all organisations. Only opt-out keywords write; nothing is read back. | E.164 number + channel `sms` + status `granted` |
| `sms.ts` (`releaseHeld`) | sms_messages (move `held` rows whose quiet window has ended to `queued`, return id and tenant id) | Quiet-hours release spans all organisations; each message is then sent inside `withTenant()`. | status `held` + scheduled time, limit 500 |
| `seo.ts` (`sitesDueForRanks`) | seo_keywords, seo_sites, seo_rankings (read tenant id and site id) | The daily rank check is a scheduler across organisations; each site is checked inside `withTenant()`. | tracked keywords with no ranking today, limit 500 |

### Shared admin logic (`packages/admin`, 3.6)

Used by the worker. Enforced by `packages/admin/test/system-role.test.ts` (no raw SQL allowed through `md_system`).

| File | Tables | Why | Key that scopes each query |
|---|---|---|---|
| `data-requests.ts` | users, sessions, webauthn_credentials, recovery_codes, oauth_identities, auth_tokens (erase or anonymise one person's sign-in account), memberships (count: does the person belong to another organisation; list members of an organisation being deleted), tenants (name for the certificate; mark closed), feature_flags (delete the organisation's flag overrides) | A person's sign-in account is global, not owned by one organisation, so erasing it cannot run under one organisation's RLS. The account is anonymised only when the person belongs to no other organisation. Everything the organisation owns is deleted inside `withTenant()` on `md_app`. Flag overrides are platform settings that `md_app` may only read. | user id of the request's subject; tenant id of the request |

The seed runs as `md_system` because it creates organisations; it is not part of the running platform.

## Rules

1. Tenant data (posts, media, campaigns, analytics, billing) is **never** read through `md_system` from a request handler. Use `withTenant()`.
2. Every `md_system` query filters by one of the keys above. No unfiltered `findMany` over a tenant table.
3. Adding a use means: add the row here, add it to the test's allow-list, and say why in the pull request. The security review at each gate reads this file.
4. The connection string for `md_system` is a separate secret from `md_app` and is never given to the web app.
