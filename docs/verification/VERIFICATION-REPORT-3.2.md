# Verification Report · Phase 3, sub-phase 3.2 Publishing core

**Project:** DigiSol MediaDispatch · **Owner:** Office of the CVO · **Date:** 9 December 2026 · **Gate:** 3.2 (awaiting CVO approval)
**Inputs:** Build plan v1.0 (gates 3.0 and 3.1 approved), design pack v1.0, Phase 3 research dossier.

## 1. Result

All 11 CI steps pass on a clean run (`infra/scripts/ci-local.sh`, forced rebuild, no cache): install, secrets scan, dependency audit,
formatting, build, lint, type check, unit, integration, OpenAPI drift and browser end-to-end. Logs: `docs/verification/3.2-ci-run/`.

| Suite | Tests | Result | Coverage (lines) |
|---|---|---|---|
| Unit: `@md/connectors` (11 platforms, errors, limits, text rules, webhooks, per-platform contract tests) | 118 | pass | 97.9% |
| Unit: `@md/publishing` (retry policy, adaptation, scheduling, queues, mail queue) | 26 | pass | 98.1% |
| Unit: `@md/preflight` (rules, severities, auto-fixes) | 12 | pass | 100% |
| Unit: `@md/core` (roles, permissions, modules, money, ids) | 23 | pass | 100% |
| Unit: `@md/api` (crypto, TOTP, JWT, rate limits, mailer, md_system register guard) | 14 | pass | 100% |
| Unit: `@md/worker` (config, md_system register guard) | 6 | pass | 100% |
| Unit: `@md/web` (API client, guards, CSP, navigation, EN/FR parity) | 28 | pass | see note |
| Integration: database (RLS attacks, append-only audit, migrations down/up, seed) | 15 | pass | n/a |
| Integration: API on real PostgreSQL 16 + TimescaleDB + Redis (3.1 suites + 19 publishing tests) | 63 | pass | n/a |
| Integration: worker with real BullMQ (publish trigger, stale-job reconcile, token refresh, health, Meta webhook) | 5 | pass | n/a |
| Browser E2E: Playwright + axe, real API and worker, fresh database | 42 | pass | n/a |
| **Total** | **352** | **0 failed** | |

Note: web unit coverage counts only pure modules (52.9% lines over the files it loads); the screens are covered by E2E.
Executor and vault are excluded from publishing unit coverage because the API and worker integration suites drive them against real PostgreSQL.
Dependency audit (production): 0 known vulnerabilities. Secrets scan: 0 findings. OpenAPI: 56 paths / 65 operations, no drift.

## 2. Definition of done for 3.2 (from the build plan)

| Item | Evidence | Status |
|---|---|---|
| Connector SDK + 11 Release-1 connectors (Facebook, Instagram, WhatsApp, X, TikTok, LinkedIn, YouTube, Threads, Pinterest, Telegram, Google Business Profile) | `packages/connectors`; one error type (8 kinds) drives retry and channel health; capability flags and limits per platform | Done (sandbox; live apps needed) |
| OAuth, token envelope encryption | State + PKCE in Redis (10 min, single use); tokens sealed with the master key; account picks sealed and bound to user and workspace; tokens never returned by the API (tested) | Done |
| Preflight engine with severity and auto-fix | `packages/preflight`: blockers, warnings and tips for length, links, schedule, channel state, token expiry, duplicates, platform quotas (X, YouTube, TikTok hand-off), AI disclosure, banned brand words; fixes "shorten" and "remove link" | Done (4 rules deferred, §5) |
| Master → adapted versions | Per-platform versions that follow the master until edited | Done |
| Compose (6 tabs) with previews | Master Post, Per-Platform Versions, Media, Preflight Check, Preview, Schedule & Publish | Done (previews approximate, §5) |
| Scheduler and BullMQ workers: idempotency, backoff with jitter, 8 attempts / 24 h, partial success, Fix & retry | `apps/worker`; one job per version with a stable job id; full-jitter backoff; partial success shown per channel | Done |
| Webhook receivers | Meta (signature), Telegram (secret header), TikTok (signature); each event stored once, then queued | Done |
| Channels (5 tabs) | Connected Accounts, Add Channel, Channel Health, Platform Limits, Posting Rules | Done |
| Live status | Server-Sent Events per workspace, with 30 s polling fallback | Done (SSE, not Socket.IO, ADR 0008) |
| Dashboard | Overview, Today's Schedule, Channel Health, Quick Create (Campaign Pulse in 3.4) | Done |
| Mail queue (carried from 3.1) | Auth emails go through BullMQ with 5 attempts | Done |
| Contract tests per connector: success, rate limit, expired token, policy rejection, outage, network drop | 10 platforms × 6 cases + WhatsApp broadcast contract (3) | Done |
| Idempotency and duplicate tests | Duplicate webhook stored once; repeated publish trigger runs once; ambiguous network drop never re-sent | Done |
| E2E compose → preflight → publish | Owner connects Facebook and LinkedIn, composes, fixes a Preflight blocker, publishes to both, sees a refusal shown as Failed with Retry and on the Dashboard | Done |
| axe | 0 serious/critical on all 15 new screens | Done |

## 3. What works now (for a non-technical tester)

1. **Channels › Add Channel:** connect a Facebook Page, Instagram, LinkedIn, YouTube, Pinterest, Threads, TikTok, X, Google Business Profile
   or WhatsApp through the platform's sign-in page; add a Telegram channel by its name. If the sign-in returns several Pages, pick one.
2. **Channels › Connected Accounts / Channel Health:** see every channel's state (healthy, reconnect needed, permission missing,
   rate limited, platform outage) and check one now.
3. **Channels › Platform Limits / Posting Rules:** see each platform's rules; set per-channel rules such as a Pinterest board.
4. **Compose:** write one master post, choose channels, adjust each platform's version, attach media, run Preflight and apply its fixes,
   preview, then publish now or schedule (Africa/Douala time).
5. **Live status:** each channel moves from Queued to Publishing to Published or Failed without reloading the page.
   A failure says what happened in plain language ("The platform refused this post. Fix the content, then retry.") with the
   platform's technical text folded under "Technical detail".
6. **Fix & retry:** retry one failed channel without re-sending the ones that went out. If a network drop leaves it unclear whether a
   post went out on X, Telegram, TikTok or WhatsApp, the post is held and a person confirms ("it went out", with its link, or retry).
7. **Dashboard:** today's posts, what needs action, channel health, quick create.

Screens: `docs/verification/3.2-screens/` (15 screens in English plus Schedule & Publish in French).
To try it locally, set `CONNECTORS_MODE=sandbox`: platforms are simulated in-process. Add `[fail:validation]`, `[fail:rate]`,
`[fail:auth]`, `[fail:outage]` or `[fail:network]` to a post to see each failure path.

## 4. Security review

Reviewed: OAuth flow (state, PKCE, redirect, account pick), token storage and logging, webhook receivers, the SSE stream, tenant
and workspace isolation on every new route, the executor's concurrency, text sent to platforms, the sandbox switch.
The security checklist was followed by hand. Found and fixed during 3.2:

| # | Finding | Severity | Fix | Proof |
|---|---|---|---|---|
| S1 | When two channels of one post finished at the same moment, the post could stay "Publishing" forever | Medium (integrity) | Post row locked during roll-up (`FOR NO KEY UPDATE`, avoids a deadlock that `FOR UPDATE` caused) | Parallel publish integration test, 3 runs green |
| S2 | The Meta webhook handshake echoed any text sent as the challenge (reflected content) | Low | Echoes only a short token of letters, digits, `-` and `_`, and only with the right verify token | Integration test |
| S3 | A NUL character in a post could inject a placeholder into LinkedIn's text format | Low | NUL stripped before escaping | Unit test |
| S4 | OAuth redirect pointed at the API origin, which production does not expose | Medium (availability) | Redirect is `PUBLIC_WEB_URL/api/channels/callback` in API and worker | Integration + E2E |
| S5 | After a network drop, a WhatsApp broadcast could message the same recipient twice on resume | Medium | Unclear recipients are counted as unconfirmed and never re-sent; if none was accepted the version is held for a person | WhatsApp contract tests |

Controls confirmed: tokens never appear in API responses, logs or error messages (tested); webhook signature and secret comparisons are
timing-safe and run before any database write; webhook bodies capped at 1 MB; OAuth state is single-use and expires in 10 minutes;
a pending account pick only opens for the same user and workspace; SSE events are filtered to the requested workspace after the
normal sign-in, two-step and permission checks; resolve links must be `https`; sandbox mode is refused in production; new md_system
uses are registered and guarded by tests (`docs/security/SYSTEM-ROLE-USES.md`), and the worker publishes through the tenant role only.

Residual risk: webhook endpoints are public by design and rely on the edge (Cloudflare WAF) for rate limiting.

## 5. Decisions and deviations

- **Live status uses Server-Sent Events instead of Socket.IO** (ADR 0008): one-way updates are all the screens need, SSE passes the
  web gateway and Cloudflare without sticky sessions, and the page also polls every 30 s if the stream drops.
- **Previews are close approximations** of each platform's layout, not pixel-exact copies.
- **Preflight rules deferred:** spelling, SEO score (3.5 with SEO module), video safe zones and image contrast (3.3 with Creative Studio).
- **Connector fixtures** are built from each platform's documented request and response shapes, not recordings of live calls; live
  recordings need DigiSol's platform apps.
- **Ambiguous failures** on platforms with no way to look a post up (X, Telegram, TikTok, WhatsApp) are held for a person instead of retried, so nothing is posted twice.
- **Errors are shown in plain language** first, with the platform's technical text available on request.
- **Moved to later sub-phases:** media upload (3.3 Media Library; 3.2 uses demo media), Campaign Pulse (3.4), Delivery Log screen (3.4; ADR 0007 had said 3.2).

## 6. Limits of this verification (honest list)

1. **Live platforms:** every connector was tested against simulated platforms. Publishing for real needs DigiSol's own developer apps and
   app reviews (Meta, TikTok, X, LinkedIn, Google, Pinterest) and a WhatsApp Business number (build plan §6).
2. **Browsers:** Chromium only; Firefox, WebKit and mobile join in 3.7.
3. **Load and chaos** (10,000 posts a minute, killing the worker or Redis mid-publish) are scheduled for 3.7.
4. **Security review:** manual review above. Semgrep, Trivy, gitleaks and ZAP run in 3.7.
5. **Next.js 16.5.x** security patch is expected on 15 Dec 2026; upgrade and re-run CI when it ships.
6. `docs/tasks/TASK-LOG.md` was started in this sub-phase and back-filled for 3.1.

## 7. Next

On approval of gate 3.2, sub-phase 3.3 Creative Studio starts: the 220-master library as core module data, Start Wizard, canvas editor,
Brand Check, Export & Resize with Standard/Lite/Ultra-lite presets, Video Studio, Media Library (upload, virus scan, rights) and Brand Kits.
