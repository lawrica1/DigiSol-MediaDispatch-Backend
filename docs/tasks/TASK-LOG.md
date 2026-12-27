# Task log

| Sub-phase | Task | Evidence |
|---|---|---|
| 3.1 | Monorepo, database with RLS, API, auth, RBAC, audit log, web shell (22 modules, EN/FR) | docs/verification/VERIFICATION-REPORT-3.1.md, 3.1-ci-run/ |
| 3.2 | Connector SDK and 11 connectors with sandbox platforms and contract tests | packages/connectors (118 tests), VERIFICATION-REPORT-3.2.md §1 |
| 3.2 | Preflight engine with auto-fixes | packages/preflight (12 tests) |
| 3.2 | Publishing executor, retry policy, vault, queues, mail queue | packages/publishing (26 unit), apps/api publishing.int.test.ts (19) |
| 3.2 | Worker (publish, reconcile, token refresh, health, webhooks) | apps/worker (6 unit, 5 integration) |
| 3.2 | API: channels, posts, webhooks, live status (SSE) | docs/openapi/openapi.json (56 paths), ADR 0008 |
| 3.2 | Screens: Dashboard (4), Compose (6), Channels (5), EN/FR | e2e/shell.spec.ts, 3.2-screens/ |
| 3.3 | Template library in the code package (220 masters, released renderer byte for byte, in-app audit of 16,480 renders) | packages/creative-library, test/library-audit.int.test.ts, ADR 0009 |
| 3.3 | Studio engine: uploads scanned before parsing, design export with LBX presets, video, AI images (sandbox) with C2PA | packages/studio, packages/media, ADR 0010 |
| 3.3 | Worker queues for media and render, daily trash purge | apps/worker |
| 3.3 | API: Studio, Media, Brand kits, Video (45 endpoints) | apps/api studio.int.test.ts, docs/openapi/openapi.json |
| 3.3 | Screens: Creative Studio (9), Media Library (6), Brand Kits (6), Video Studio (7), EN/FR | e2e/studio.spec.ts, 3.3-screens/ |
| 3.3 | Fixes found in the live run: one-workspace members could not load their workspace; Brand Check save loop | e2e/studio.spec.ts, VERIFICATION-REPORT-3.3.md |
| 3.3 | Accessibility check on all 28 new screens; fixed button names and keyboard scrolling of tables | e2e/studio.spec.ts |
| 3.3 | Gate change: doodle layer rebuilt on Konva (Select and move tool), export keeps SVG from the same geometry, pixel parity test | apps/web doodle-stage.tsx, e2e/studio.spec.ts, ADR 0009 |
| 3.4 | Research dossier: platform rules for insights, inbox replies, boosts, calendar and reports | docs/research/PHASE-3.4-RESEARCH.md |
| 3.4 | Migration 0006 (campaigns, approvals, inbox, metrics hypertable, reports, notifications, contracts, time, ad spend), seed sample workspace | packages/db, apps/api test/engage.int.test.ts |
| 3.4 | Rules package `@md/engage` (time zones, holidays, recurrence, best times, inbox windows, boosts, approvals, reports, notify) | packages/engage (unit tests) |
| 3.4 | API: about 95 endpoints for the seven modules and the public client review page | apps/api routes/engage.ts, docs/openapi/openapi.json, ADR 0011 |
| 3.4 | Worker: replies, inbox and insights sync, reports, recurring posts, reminders, SLA, boost pacing (sandbox), digests | apps/worker engage.ts, engage-scan.ts, test/engage.int.test.ts |
| 3.4 | Screens: Campaigns (6), Calendar (5), Approvals (5), Inbox (7), Analytics (7), Notifications (4), Clients (6), Campaign Pulse, client review page, EN/FR | e2e/engage.spec.ts, 3.4-screens/ |
| 3.4 | Fixes found in the live run: Approve was offered on your own request; used review links now say so plainly; replies on sample channels explain why they cannot be sent | e2e/engage.spec.ts, VERIFICATION-REPORT-3.4.md |
| 3.5 | Payments package: state machine, Campay, Fapshi and Stripe adapters with recorded replays, router, reconciliation, invoices, credits; Stripe API pinned | packages/payments (41 tests, state machine 100% lines and branches), ADR 0012 |
| 3.5 | SMS package: Africa's Talking and Twilio, safe failover, STOP/ARRET, quiet hours, delivery reports | packages/sms (unit tests) |
| 3.5 | AI gateway: Claude provider with structured output and server-side fallbacks, sandbox provider, brand voice, safety filter, pricing | packages/ai-gateway (unit tests) |
| 3.5 | SEO package: polite crawler with private-address guard, audit rules, fixture website, DataForSEO and Google adapters, social and local checks | packages/seo ("finds every seeded issue and nothing else") |
| 3.5 | Migration 0007 (payments, invoices, credits, SMS, contacts and consents, places, geo targets, AI requests and keys, prompts, SEO), sample data | packages/db, apps/api test/growth.int.test.ts |
| 3.5 | API: 72 endpoints for Billing, Audience & Geo, AI Hub and SEO; payment and SMS callbacks | apps/api routes/growth.ts (18 integration tests), docs/openapi/openapi.json |
| 3.5 | Worker: invoice PDFs, SMS broadcasts and sends, held SMS release, payment reconciliation, crawls and rank checks | apps/worker growth.ts, test/growth.int.test.ts |
| 3.5 | Screens: Billing (5) and the sandbox checkout page, Audience & Geo (5), AI Hub (7), SEO (9), EN/FR | apps/web screens/growth, e2e/shell.spec.ts, 3.5-screens/ |
| 3.5 | Fixes found in the live run: voice-over chose a voice that cannot speak French; receipt buttons named differently from their text | e2e/shell.spec.ts, VERIFICATION-REPORT-3.5.md |
| 3.6 | Migration 0008 (API keys and tokens, outgoing webhooks and deliveries, feature flags, data requests, impersonations, support tickets, platform credentials), seed flags and sample ticket | packages/db, db RLS tests |
| 3.6 | Admin package `@md/admin`: keys and tokens, Standard Webhooks signing and retries, flags, admin network checks, platform credentials, data export and deletion with certificate | packages/admin (19 tests), ADR 0013 |
| 3.6 | API: about 45 endpoints for Security & Audit, Settings and the Super Admin console; read-only impersonation | apps/api test/admin.int.test.ts, docs/openapi/openapi.json (261 paths) |
| 3.6 | Worker: webhook deliveries, data exports and deletions, due-job requeue, heartbeat (`md-admin` queue) | apps/worker test/admin.int.test.ts (5) |
| 3.6 | Screens: Security & Audit, Settings, Super Admin console (15 tabs), impersonation banner, EN/FR | apps/web screens/admin, e2e/shell.spec.ts, e2e/roles.spec.ts, 3.6-screens/ |
| 3.6 | Desktop app (Tauri 2): server setup, tray, close to tray, single window, `mediadispatch://` links; Linux and Windows installers built, macOS by workflow | apps/desktop, .github/workflows/desktop.yml, launch test screenshots |
| 3.6 | Fixes found in the run: organisation deletion stopped on append-only ledgers; the platform owner could be suspended; keys were checked after the request body; a hydration error on Developer API; the desktop app stopped when link registration tools were missing | VERIFICATION-REPORT-3.6.md §4 |
| 3.7 | Research dossier: test tools and versions (k6, Trivy, gitleaks, Semgrep, ZAP), ASVS 5.0, load and failure test method | docs/research/PHASE-3.7-RESEARCH.md |
| 3.7 | Browser matrix: Chromium, Firefox, WebKit, Pixel 7, iPhone 15 on every module and child tab; page-width check on 126 screens; fixes for WebKit and Firefox timing, phone layouts (grid children could overflow) | apps/web e2e/, playwright.config.ts, docs/verification/3.7/browsers |
| 3.7 | Visual comparison of all 132 screens, light and dark | apps/web e2e/visual.spec.ts, `pnpm --filter @md/web test:visual` |
| 3.7 | Security: ASVS 5.0 level 2 checklist (253 requirements) with gaps fixed (cookie prefixes, session limits, recovery code hashing, refused requests logged); security inventories | docs/security/ASVS-5.0-L2-CHECKLIST.md, docs/security/SECURITY-INVENTORIES.md |
| 3.7 | Scans: pnpm audit, gitleaks, Semgrep, Trivy (code and images), ZAP baseline; findings fixed or triaged; sign-in redirect and form method fixes from ZAP | infra/scripts/security-scans.sh, docs/verification/3.7/SCAN-TRIAGE.md |
| 3.7 | Tools: master key rotation (re-seals every sealed value in one transaction) and audited two-step reset for lost devices | packages/db rotate-master-key.ts, reset-mfa.ts (integration tests) |
| 3.7 | Production files: images on Ubuntu 24.04 with Node.js 26.15.0 (December security release), compose stack with TimescaleDB, pgBackRest, Loki, Alloy and Grafana, Caddy, Cloudflare Tunnel | infra/prod, ADR 0014 |
| 3.7 | Deployment rehearsal on Ubuntu 24.04 from the DID, backup and point-in-time restore drill, key rotation rehearsed | infra/prod/rehearsal, docs/verification/3.7/deploy-rehearsal-2.log, restore-drill-2.json |
| 3.7 | Runbooks R1 to R10 | docs/runbooks |
| 3.7 | Release checks wired into `RELEASE=1 infra/scripts/ci-local.sh` and `.github/workflows/release-checks.yml`; CI services from the dev compose file | infra/scripts/ci-local.sh, .github/workflows |
| 3.7 | Load test: 500 users and 10,000 posts due in the same minute; fixed API keys being refused by permission checks inside services, Analytics overview kept 60 s per workspace | infra/load, docs/verification/3.7/load.md, apps/api test/admin.int.test.ts |
| 3.7 | Failure test: worker and Redis killed while publishing; 0 lost, 0 published twice | infra/load/chaos.sh, docs/verification/3.7/chaos.md |
| 3.7 | Accessibility check (axe) on all 132 screens in light and dark inside the visual check; test databases use one shared role password (fixes a race between packages); OpenAPI file regenerated for the `__Host-` cookie name | apps/web/e2e/visual.spec.ts, packages/db/src/testing |
| 3.7 | Final release pipeline: 14 of 14 steps pass (808 tests, 5 browsers × 65 journeys, visual and axe on 264 screen views, scans) | docs/verification/3.7-ci-run |
| 3.7 | As-built design pack and Verification Report 3.7 | phase2/DSG-MEDIADISPATCH-DOCS-v1.0.html, docs/verification/VERIFICATION-REPORT-3.7.md |
| 1.0.x | Admins can sign one member out of the organisation on every device (People › Sign out everywhere, `POST /api/members/{id}/sign-out`, audited); ASVS V7.4.5 now met (203 met, 6 partly met) | apps/api test/team.int.test.ts, docs/security/ASVS-5.0-L2-CHECKLIST.md, frontend apps/web screens/users.tsx |
| 1.0.x | Channels warn before they stop posting: a notice (in-app and email) to everyone who may reconnect the channel when its token cannot be renewed, 7 days and 1 day before it expires, and when it is disconnected (expired, revoked or permission removed); new event `channel.expiring`, `channel.disconnected` now sent | apps/worker test/worker.int.test.ts, packages/engage, frontend apps/web/messages |
| 1.0.x | Next.js 16.5.1 → 16.5.3 (16.5.2 fixes 5 high and 3 moderate advisories); production build passes | frontend apps/web/package.json, pnpm-lock.yaml |
