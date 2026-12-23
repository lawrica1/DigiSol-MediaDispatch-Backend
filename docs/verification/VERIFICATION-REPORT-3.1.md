# Verification Report · Phase 3, sub-phase 3.1 Foundation

**Project:** DigiSol MediaDispatch · **Owner:** Office of the CVO · **Date:** 9 December 2026 · **Gate:** 3.1 (awaiting CVO approval)
**Inputs:** Build plan v1.0 (gate 3.0 approved 8 Dec 2026), design pack v1.0.

## 1. Result

All 11 CI steps pass on a clean run (`infra/scripts/ci-local.sh`, forced rebuild, no cache): install, secrets scan, dependency audit,
formatting, build, lint, type check, unit, integration, OpenAPI drift and browser end-to-end. Logs: `docs/verification/3.1-ci-run/`.

| Suite | Tests | Result | Coverage (statements) |
|---|---|---|---|
| Unit: `@md/core` (roles, permissions, modules, money, ids) | 18 | pass | 100% |
| Unit: `@md/api` (crypto, TOTP, JWT, rate limits, breach check, mailer, md_system register guard) | 18 | pass | 92.5% |
| Unit: `@md/web` (API client, return-path guard, client-IP guard, CSP, navigation, EN/FR parity) | 28 | pass | 96.9% |
| Integration: database (row-level security attacks, append-only audit, migrations down/up, seed) | 15 | pass | n/a |
| Integration: API (auth, team, security keys, social sign-in) on real PostgreSQL 16 + TimescaleDB | 44 | pass | n/a |
| Browser E2E: Playwright + axe, real API, fresh database per run | 38 | pass | n/a |
| **Total** | **161** | **0 failed** | |

Dependency audit (production): 0 known vulnerabilities. Secrets scan: 0 findings.

## 2. Definition of done for 3.1 (from the build plan)

| Item | Evidence | Status |
|---|---|---|
| Monorepo, `packages/config` | pnpm 12 + Turborepo; shared ESLint/TS presets used by api, core, db | Done |
| `packages/db`: every §12 entity, reversible migrations, RLS, seed | 62 tables; 0001–0003 with `down.sql`; RLS forced on every tenant table; seed "DigiSol Group" (10 internal workspaces) + fictional "Mboa Foods SARL" | Done |
| API: Express 5, Zod, OpenAPI 3.1 at `/api/docs`, Pino, Helmet, CSRF, rate limits | 36 paths / 41 operations in `docs/openapi/openapi.json`; drift check in CI | Done |
| Auth: Argon2id, magic link, TOTP, WebAuthn for Super Admin, rotating refresh, lockout, Turnstile | Integration suites; E2E two-step setup and second sign-in | Done |
| Social sign-in Google, Microsoft, Facebook | Integration tests against simulated providers (PKCE, state, nonce, verified-email rule) | Done (live keys needed) |
| RBAC for 8 roles; Internal vs Client workspaces | Matrix in `@md/core`, enforced by API and shown read-only in Team › Roles & Permissions; E2E per role | Done |
| Audit log | Append-only; Security › Audit Log screen with filter and paging | Done |
| Web shell: sidebar of 22 modules, top bar, workspace switcher, child tabs, EN/FR, light/dark, low-bandwidth, DigiSol theme | All 132 tabs open (Super Admin) / 126 (Tenant Owner); French labels for every module and tab; navy rule for Internal, amber for Client | Done |
| docker-compose: Postgres 16 + TimescaleDB, Redis 7, Meilisearch, Loki | `infra/docker-compose.dev.yml` (+ Mailpit for local email) | Done (see limits) |
| CI workflow | `.github/workflows/ci.yml`; run locally with `infra/scripts/ci-local.sh` (no GitHub repo, as decided) | Done |
| RLS cross-tenant attack tests; auth security tests | 15 database + 44 API integration tests | Done |
| axe on the shell | 0 serious/critical on all 14 public pages (EN, FR) and one screen per module in light and dark | Done |
| security-review | Manual review (section 4) | Done, see limits |

## 3. What works now (for a non-technical tester)

1. Create an organisation, confirm the email, sign in. Owners and admins are walked through two-step sign-in and get 10 recovery codes.
2. Sign in with a password, an emailed link, an authenticator code, a recovery code or a security key.
3. Switch workspace (Internal / Client), language (EN/FR), theme (light/dark) and low-bandwidth mode; all are remembered.
4. Team & Access: see people, change roles, remove people, invite by email, revoke invitations, create and trash workspaces,
   see the role matrix, see and sign out your devices.
5. Security & Audit › Audit Log: every sign-in and admin action, filterable. Settings › Profile: name, email language, two-step sign-in,
   security keys, password change.
6. Every other tab opens with its name and says which sub-phase builds it (3.2 to 3.6).

Screens: `docs/verification/3.1-screens/` (sign-in EN/FR, two-step setup, recovery codes, dashboard, team, role matrix, profile,
client workspace in French, audit log in dark theme, phone width).

## 4. Security review

Reviewed: authentication flows, session and cookie handling, CSRF, tenant isolation, the web-to-API gateway, open redirects, XSS sinks,
headers and CSP, secrets handling, dependency audit. Found and fixed during 3.1:

| # | Finding | Severity | Fix | Proof |
|---|---|---|---|---|
| S1 | The web gateway passed a client's own `X-Forwarded-For`, so anyone could choose their IP and slip past per-IP rate limits | High | Gateway strips all forwarding headers; only a configured trusted edge header is used (ADR 0006) | Unit tests + E2E "a client cannot choose its own IP" |
| S2 | A mail outage made "forgot password" return 500 for real accounts and 202 for unknown ones (account enumeration) | Medium | Unauthenticated emails sent in the background, failures logged (ADR 0007) | E2E "forgot password always answers the same way" |
| S3 | Gateway accepted dot segments in the path | Low | Rejected with 404 before forwarding | Code + review |
| S4 | Sign-in page could loop re-rendering (client crash) on an unexpected API shape | Medium (availability) | Fixed parsing; effects run once | E2E public pages |

Controls confirmed: RLS fails closed; md_system uses are registered and test-guarded (`docs/security/SYSTEM-ROLE-USES.md`);
per-request CSP nonce with `strict-dynamic`, `frame-ancestors 'none'`; HSTS; httpOnly cookies; CSRF double submit + Origin check;
refresh-token reuse revokes the family; return paths limited to in-app paths; no `dangerouslySetInnerHTML`/`eval`; `.env` git-ignored.

## 5. Decisions and deviations

- **Colour tokens.** Three design-pack tokens darkened slightly to pass WCAG AA at small sizes: ink-faint #6b7480 → #5f6873, ok #2f7d4f → #276b43, warn #a2660a → #8a5508. Brand navy and blue unchanged; blue never used for text.
- **Web fonts** (IBM Plex, OFL) self-hosted, Latin subset (English and French), 140 KB, not loaded at all in low-bandwidth mode.
- **Default workspace** is the organisation's first one ("DigiSol Group").
- **Mail** goes out in the background now and moves to the BullMQ queue with retries in 3.2.
- Screens wired early because the 3.1 API serves them: Team (5 tabs), Security › Audit Log, Settings › Profile. Their remaining features (trash list and restore, resend invitation, login activity, API keys) come in 3.6 as planned.

## 6. Limits of this verification (honest list)

1. **Browsers:** E2E ran on Chromium only (build 1243 pre-installed here, selected with `PW_CHROMIUM_PATH`). Firefox, WebKit and the mobile project join in 3.7 as planned. A 390 px phone-width check runs in Chromium.
2. **Security review:** done by hand against the security checklist. `gitleaks` is not installed here; a pattern scan ran instead. Semgrep, Trivy and ZAP are scheduled for 3.7.
3. **Compose stack:** PostgreSQL/Timescale and Redis ran in Docker here. Meilisearch, Loki and Mailpit are defined in the compose file but were not started in this container; nothing in 3.1 uses them yet.
4. **Live services:** social sign-in, Turnstile, SMTP and HIBP were tested with simulated providers; live keys are DigiSol-side items (build plan §6).
5. **Next.js 16.5.x** security patch is expected on 15 Dec 2026 (research R-risk); upgrade and re-run CI when it ships.
6. The screenshots were taken before the default-workspace change, so they show "Cybersecurity Division" as the starting workspace.

## 7. Next

On approval of gate 3.1, sub-phase 3.2 Publishing core starts: connector SDK and the 11 Release-1 connectors with recorded fixtures,
Preflight engine, Compose (6 tabs), scheduler and BullMQ workers (including the mail queue), Channels (5 tabs), Dashboard.
