# DigiSol MediaDispatch · Phase 3 Build Plan

**Document:** DSG-MD-P3-PLAN · **Version:** 1.0 · **Date:** 8 Dec 2026 · **Owner:** Office of the CVO · **Status:** approved by the CVO (gate 3.0, 8 Dec 2026)

Inputs: design pack v1.0 (SDD, DID, UM, 132 UI screens, 22 modules), Creative Studio template library v1.0 (220 masters, renderer, LBX export presets), Phase 2 and Phase 3 research dossiers.

## 1. How the work is cut

Phase 3 is split into eight sub-phases. Each one ends with working, tested code, a Verification Report and a CVO gate, exactly as the design and library work did. Each sub-phase is delivered as a versioned zip of the whole monorepo in `mediadispatch/phase3/` (Carl's choice of 8 Dec: project files only), plus its report.

| Sub-phase | Delivers | Gate evidence |
|---|---|---|
| **3.0 Plan** | This plan and the research dossier | Accepted by Carl |
| **3.1 Foundation** | pnpm + Turborepo monorepo; `packages/config`, `packages/db` (Prisma schema for every §12 entity, reversible migrations, RLS policies, seed "DigiSol Group" internal tenant + fictional client "Mboa Foods SARL"); `apps/api` (Express 5, Zod validation, OpenAPI 3.1 at `/api/docs`, Pino logs, Helmet, CSRF, rate limits); auth (Argon2id passwords, magic link, TOTP 2FA, WebAuthn for Super Admin, JWT access + rotating refresh cookies, lockout, Turnstile check); RBAC for the 8 roles; tenant/workspace model with Internal vs Client types; audit log; `apps/web` shell in the CoreSuite layout (sidebar of 22 modules, top bar, workspace switcher, child tabs, EN/FR, light/dark, low-bandwidth mode) with the DigiSol theme; docker-compose for Postgres 16 + TimescaleDB, Redis 7, Meilisearch, Loki; CI workflow | Unit + integration tests green; RLS cross-tenant attack tests; auth security tests; axe on the shell; security-review |
| **3.2 Publishing core** | Connector SDK + 11 Release-1 connectors (Facebook, Instagram, WhatsApp, X, TikTok, LinkedIn, YouTube, Threads, Pinterest, Telegram, Google Business Profile) with OAuth, token envelope encryption, limits and capability flags; Preflight engine (every §6 rule, severity, auto-fix); master → adapted versions; Compose module (6 tabs) with pixel previews; scheduler and BullMQ publish workers (idempotency, backoff with jitter, 8 attempts/24 h, partial success, Fix & retry); webhook receivers; Channels module (5 tabs); live status over Socket.IO; Dashboard module | Contract tests per connector for success, rate limit, expired token, policy rejection, partial failure; idempotency and duplicate tests; E2E compose → preflight → publish |
| **3.3 Creative Studio** | Creative Studio (9 tabs) with the 220-master library as core module data (not a separate system), Start Wizard, Konva canvas editor, doodle tools (perfect-freehand, Rough.js), locked template elements, Brand Check, Export & Resize with Standard/Lite/Ultra-lite presets (FFmpeg worker), AI Generate hook; Video Studio (7 tabs); Media Library (6 tabs, ClamAV scan, rights and expiry); Brand Kits (6 tabs) | Library audit re-run in app (16,480 renders, 0 fails); LBX size/quality tests; wizard E2E under 5 minutes |
| **3.4 Plan, engage, measure** | Campaigns (6 tabs incl. Boost & Paid Ads with two-person approval), Calendar & Scheduler (5 tabs, Cameroon holidays, Africa/Douala default), Approvals & Workflow (5 tabs, guest review links), Unified Inbox (7 tabs, WhatsApp 24-h window), Analytics & Reports (7 tabs, Timescale metrics, PDF/XLSX scheduled reports), Notifications (4 tabs), Clients & Portfolio (6 tabs) | Unit/integration per module; E2E inbox reply and approval journeys; report export tests |
| **3.5 Money, messaging, AI, SEO** | Payment Service state machine with Campay, Fapshi and Stripe adapters, reconciliation job, invoices (PDF), credits; Billing (5 tabs); SMS gateway (Twilio, Africa's Talking, failover, STOP/ARRET, quiet hours); Google Maps features and Audience & Geo (5 tabs); AI Gateway (Claude default, pluggable, credits, safety filter, brand voice) and AI Hub (7 tabs); SEO & Discoverability (9 tabs) with crawler, DataForSEO/Google adapters, fixture website | Payment state-machine tests ≥ 85% coverage; Campay demo and Fapshi sandbox replays; Stripe webhook replay; crawler finds every seeded issue with zero false positives |
| **3.6 Admin and desktop** | Team & Access (5 tabs), Security & Audit (5 tabs incl. GDPR / Law 2024/017 export and deletion), Settings (6 tabs, signed outbound webhooks, developer API keys), Super Admin (6 tabs, feature flags, impersonation read-only and audited); Tauri 2 desktop shell (Linux build here; Windows/macOS build scripts) | Permission matrix tests for every role × action; deletion certificate test |
| **3.7 Full verification** | Playwright E2E across Chromium, Firefox, WebKit and mobile viewport for every module and child tab; visual regression of 132 screens; axe zero serious/critical; k6 load (500 users, 10,000 posts in one minute); chaos (kill worker and Redis mid-publish); Semgrep, npm audit, Trivy, gitleaks, ZAP baseline; ASVS 5.0 L2 checklist; deployment rehearsal on a clean Ubuntu 24.04 host from the DID; backup and restore drill; runbooks; as-built SDD/DID/UM update; final Verification Report | All suites green with reports attached; Carl's sign-off |

Each sub-phase reuses the design pack as its specification: screen layouts from `ui_spec.js`, behaviour rules from `modules.py`, entity fields from the SDD ERD, and UM task steps as E2E scripts.

## 2. Repository layout

As the SDD repository layout, plus `packages/creative-library` (the 220 masters, formats and renderer from the template library, versioned) and `packages/payments/{campay,fapshi,stripe}`.

## 3. Stack (pinned from the Phase 3 dossier)

Node 26 LTS · pnpm 12 · Turborepo 2.11 · TypeScript 6.0 strict · Next.js 16.5.x · React 19.3 · Tailwind 4.3 · shadcn/ui · Express 5.3 · Zod 4 · Prisma 7.10 · PostgreSQL 16 + TimescaleDB · Redis 7 · BullMQ 6 · Socket.IO 4.8 · Meilisearch · Loki · Vitest 5 · Playwright 1.65 · Testcontainers 12 · MSW 3 · Tauri 2.

## 4. Definition of done (every task)

Acceptance criteria written before the task starts; strict TypeScript with no unjustified `any`; ESLint and Prettier clean; every external call wrapped with timeout, retry policy, structured log and error mapping; secrets only from environment or Docker secrets; migrations reversible; risky features behind flags; tests written and green; task logged in `docs/tasks/TASK-LOG.md` with evidence link.

## 5. Test strategy (from `engineering:testing-strategy`)

| Layer | Tool | What | Target |
|---|---|---|---|
| Unit | Vitest | Services, preflight rules, adapters, payment state machine, permission checks, adapters' mapping | ≥ 85% lines on services, adapters, preflight, payments |
| Integration | Supertest + Testcontainers (real Postgres + Redis) | Every API route: happy path, validation, authz per role, tenant isolation | Every route |
| Contract | MSW / nock with recorded fixtures | Each connector and payment adapter: success, rate limit, expired token, policy rejection, partial failure, timeout | 6 cases per adapter minimum |
| Data integrity | Vitest + real DB | RLS: a session for tenant A can never read or write tenant B (direct SQL attempts included); idempotent publish; no duplicate payment credit | Zero leaks |
| E2E | Playwright (4 browsers + mobile) | UM task scripts for every module and child tab; the top journeys of §11 | Every tab |
| Visual | Playwright screenshots | 132 screens, light and dark | Baseline approved at 3.7 |
| Accessibility | axe-core in E2E | Every screen | 0 serious/critical |
| Load | k6 | 500 users; 10,000 scheduled posts in the same minute | p95 < 300 ms; 0 lost jobs |
| Chaos | Scripted kills | Worker and Redis killed mid-publish | 0 duplicates, 0 lost |
| Security | Semgrep, npm audit, Trivy, gitleaks, ZAP baseline, ASVS 5.0 L2 checklist | Whole repo and running stack | 0 high/critical open |

## 6. What only DigiSol can provide (needed before go-live, not before the build)

1. Developer apps and app reviews: Meta (incl. WhatsApp Business), TikTok, LinkedIn, X, Google (YouTube, Business Profile, Maps, Search Console), Pinterest, Telegram bot.
2. Credentials: Campay app (username, password, webhook key), Fapshi (apiuser, apikey, webhook secret, direct-pay enablement), Stripe account on the foreign entity, Twilio / Africa's Talking, Anthropic API key, DataForSEO, Cloudflare zone, Contabo VPS.
3. A DigiSol staff member for the non-technical wizard → publish test.

Until these exist, everything is built and proven against recorded fixtures and public sandboxes; each provider has a one-command live smoke test for when keys arrive.

## 7. Order of work and next gate

On approval of 3.0, sub-phase 3.1 starts immediately. Its Verification Report and zip come back for gate 3.1, and so on through 3.7.
