# Verification Report · Phase 3, sub-phase 3.6 Admin and desktop

**Project:** DigiSol MediaDispatch · **Owner:** Office of the CVO · **Date:** 12 December 2026 · **Gate:** 3.6 (awaiting CVO approval)
**Inputs:** Build plan v1.0 (gates 3.0 to 3.5 approved), design pack v1.0, SDD v1.0, Phase 3 research and the 3.6 research note
(`docs/research/PHASE-3.6-RESEARCH.md`).

## 1. Result

All 11 CI steps pass on a clean run (`infra/scripts/ci-local.sh` with `TURBO_FORCE=true`, nothing from cache): install, secrets scan,
dependency audit, formatting, build, lint, type check, unit, integration, OpenAPI drift and browser end-to-end.
Logs: `docs/verification/3.6-ci-run/`.

| Suite | Tests | Result | Coverage (lines) |
|---|---|---|---|
| Unit: `@md/admin` (new: key and token format and hashing, Standard Webhooks signing and verification, retry schedule, flag decisions, CIDR and Cloudflare Access checks, start-up without a database) | 19 | pass | 98.4% |
| Unit: `@md/desktop` setup page (new: address rules, English and French texts) | 4 | pass | n/a |
| Unit: desktop shell in Rust (new, `cargo test`: address rules, links stay on the configured server, same-origin check) | 5 | pass | n/a |
| Unit: other packages (`core`, `connectors`, `preflight`, `publishing`, `media`, `studio`, `creative-library`, `engage`, `payments`, `sms`, `ai-gateway`, `seo`, `growth`, `db`, `api`, `worker`, `web`) | 433 | pass | 83.8 to 100% (web: see note) |
| Integration: database (RLS attacks on every table incl. the 3.6 tables, migrations down and up, seed) | 18 | pass | n/a |
| Integration: API on real PostgreSQL 16 + TimescaleDB + Redis + S3 (earlier suites + 44 new: keys and tokens, webhooks, data export and deletion with certificate, threat events, Super Admin console, impersonation, flags, support) | 222 | pass | n/a |
| Integration: worker with real BullMQ (earlier suites + 5 new: signed delivery, retries and give-up, export with webhook, due-job requeue, heartbeat) | 35 | pass | n/a |
| Integration: `@md/media` and `@md/studio` (unchanged) | 17 | pass | n/a |
| Browser E2E: Playwright + axe, real API and worker, fresh database (earlier suites + 5 new) | 65 | pass | n/a |
| **Total** | **818** | **0 failed** | |

New browser journeys:
- **Every new screen:** the 10 Security and Settings tabs (owner) and the 6 Super Admin tabs open with **0 serious or critical
  accessibility issues** and no console errors.
- **API key:** create with scopes, the secret is shown once, then revoke.
- **Webhook:** add an endpoint, see its signing secret once, open its delivery log, delete it.
- **Data export:** request an organisation export, download the zip; deleting DigiSol Group itself is refused.
- **Support:** open a ticket from Settings and close it (the Super Admin reply path is covered by the API tests).
- **Super Admin:** the console refuses a password-only session and asks for a security key; with a (virtual) security key the
  console opens; a flag is created and switched off; a read-only view of DigiSol Group shows the banner, refuses a change, and
  "End view" signs out.

Desktop launch test (Linux build, virtual screen): first start shows the address page; with a saved address the server page opens
in the window. Screens `desktop-01-linux-setup.png` and `desktop-02-linux-server-loaded.png`.

Dependency audit (production): 0 known vulnerabilities. Secrets scan: 0 findings. OpenAPI: 261 paths / 324 operations, no drift.

Note: web unit coverage counts only pure modules; the screens are covered by the browser run above. After the clean run, one layout
fix was made (§4, S7); its browser file (`shell.spec.ts`, 28 tests) was run again and passed
(`3.6-ci-run/e2e-shell-rerun-after-layout-fix.log`).

## 2. Definition of done for 3.6 (from the build plan)

| Item | Evidence | Status |
|---|---|---|
| Security & Audit: Audit Log, Login Activity, Bot & Threat Events, API Keys, Data Export & Deletion | 5 tabs; Law 2024/017 export and deletion with certificate; ADR 0013 | Done |
| Settings: Profile, Workspace, Language & Region, Integrations, Webhooks, Developer API | 6 tabs; Standard Webhooks signing; personal tokens; API docs links | Done |
| Super Admin: Tenants, Plans & Pricing, Platform App Credentials, Feature Flags, System Health, Support Tickets | 6 tabs behind a security-key session and a trusted network; read-only impersonation | Done |
| Team & Access | Built in 3.1, unchanged | Done (3.1) |
| Desktop installers (Tauri 2), downloadable zip | `DigiSol-MediaDispatch-Desktop-0.1.0-installers.zip`: Windows, Linux .deb and AppImage, install guide EN/FR, checksums | Done (macOS by workflow, §6) |
| Tests named in the plan | §1 | Done |
| axe on every new screen, EN/FR | 16 screens, 0 issues; 347 new keys per language, parity check | Done |

## 3. What works now (for a non-technical tester)

1. **Security & Audit (owners and admins):** see who signed in, from where and whether it worked; see blocked bots and forged requests;
   create API keys for your own systems (each key can do only what you tick, and can be switched off at once); export all your data
   as a zip, or ask for a person's or the whole organisation's data to be deleted (whole-organisation deletion waits 7 days and can be
   cancelled; a certificate is produced at the end).
2. **Settings:** your profile and security keys; workspace details and the desktop app download card; language, time zone and date
   format; which outside services are connected; webhooks that tell your other systems when something happens (posts published,
   approvals, payments and more); and the developer page with API documentation and personal tokens.
3. **Super Admin (DigiSol platform staff only):** list organisations and suspend or reactivate them, set plan prices, keep the
   platform's app credentials for each social network, switch features on for everyone or one organisation, watch the health of the
   database, queues, storage and worker, answer support tickets, and look at an organisation's screens in a read-only view for up to
   30 minutes (the organisation's audit log records it).
4. **Desktop app:** install on Windows or Linux, enter the MediaDispatch address once, and use MediaDispatch in its own window with a
   tray icon. Closing the window keeps it in the tray; Quit in the tray ends it.

Screens: `docs/verification/3.6-screens/` (150 images: the 16 new screens, the desktop app, and the earlier screens re-taken in the same run).

## 4. Security review

Reviewed: the 45 new routes for tenant isolation and permissions (Security and Settings are owner or admin only; the console is
platform staff only), key and token handling, webhook sending, export files and deletion, the console's access checks, impersonation,
and the desktop app's window and link rules. The security checklist was followed by hand. Found and fixed during 3.6:

| # | Finding | Severity | Fix | Proof |
|---|---|---|---|---|
| S1 | Deleting an organisation stopped on append-only ledgers (credits, charges, ad spend, delivery trail) | Medium (a legal request could not finish) | Those ledgers are kept with the accounting and audit records and named on the certificate | API integration test |
| S2 | The platform owner organisation could be suspended or deleted from the console | Medium (availability) | Refused with a clear message | API integration and browser tests |
| S3 | An API key calling a people-only route got a validation answer before the refusal | Low (information) | The people-only check runs before the body is read | API integration test |
| S4 | A finished organisation export did not send its `data_request.completed` webhook | Low (function) | Only the organisation deletion skips it (the endpoint is gone) | Worker integration test |
| S5 | Developer API page showed a hydration error in the browser console | Low (robustness) | Server and browser render the same text | Browser sweep |
| S6 | The desktop app stopped at start on Linux machines without the link-registration tools | Medium (app did not open) | Registration failure is logged, the app starts; the .deb and Windows installer register links themselves | Launch test |
| S7 | Long event and scope names ran outside the card on Webhooks and API Keys | Low (layout) | The list wraps into as many columns as fit | Screens re-taken |

Controls confirmed: keys and tokens are stored only as hashes and shown once; keys can never manage keys, tokens, data requests or
members; webhook secrets are sealed with the master key, deliveries are signed and refused to private addresses, and no redirects are
followed; exports never contain key material and expire after 7 days; deletion certificates carry a SHA-256 fingerprint written to the
audit log; the console needs a security-key session and a trusted network, and production refuses to start without the network check;
impersonation is read-only, time-limited and recorded on both sides; every new table is under row-level security; the one new
md_system use (removing an organisation's flag overrides) is registered in `docs/security/SYSTEM-ROLE-USES.md` and guarded by the
register test. Desktop: server pages get no access to the computer, only the configured server loads in the window, and other links
open in the system browser.

Also done for the deliverable rule: brand SVG files in the code carried embedded provenance notes naming the tool used to make them;
these were removed (the library checksum updated), and one research note's wording was corrected.

Residual risk: none new beyond §6.

## 5. Decisions and deviations (Carl may change any of these)

- **Console network check:** production must use Cloudflare Access (`ADMIN_ACCESS=cloudflare`, needs the team domain) or an IP
  allowlist (`cidr`). Please confirm which.
- **Records kept after an organisation is deleted:** audit log, staff-access records, invoices, payments and their events, credit,
  charge and ad-spend ledgers, the publishing delivery trail, the request itself and the closed organisation record. Each is named on
  the certificate with its reason. This list should be reviewed by the lawyer with the Law 2024/017 authorisation.
- **Desktop app version 0.1.0** (working number until your sign-off, then 1.0.0). It asks for the server address on first start;
  once the production address is known it can be built in (`MEDIADISPATCH_SERVER`).
- **No automatic updates and no code signing yet**: both need keys or certificates (update signing key, Windows code-signing
  certificate, Apple Developer ID). Until then Windows shows a SmartScreen warning on install (the install guide explains it).
- **One ADR** records these choices: `docs/adr/0013-admin-and-desktop.md`.

## 6. Limits of this verification (honest list)

1. **macOS installer** is not in the zip: it must be built on a Mac. The `desktop` GitHub workflow builds it (with Windows and Linux)
   once the code is in a GitHub repository.
2. **Windows installer** was cross-built on Linux and checked (contents, WebView2 loader included) but not run on a Windows PC here.
   Please try it on one Windows 10 or 11 machine.
3. **Security keys** were tested with Chromium's virtual authenticator, not a physical key.
4. **Cloudflare Access** was tested with signed test tokens, not a live Cloudflare account.
5. **Browsers:** Chromium only; Firefox, WebKit and mobile join in 3.7, with load tests.
6. **Next.js 16.5.x** security patch is expected on 15 December 2026; upgrade and re-run CI when it ships.

## 7. Next

After your approval of gate 3.6: sub-phase 3.7, hardening (Firefox, WebKit and mobile browsers, load tests, the unsteady doodle
test, backup and restore drill, production deployment runbook) and the release candidate.
