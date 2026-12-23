# Verification Report · Phase 3, sub-phase 3.4 Plan, engage and measure

**Project:** DigiSol MediaDispatch · **Owner:** Office of the CVO · **Date:** 12 December 2026 · **Gate:** 3.4 (awaiting CVO approval)
**Inputs:** Build plan v1.0 (gates 3.0 to 3.3 approved), design pack v1.0, SDD v1.0, 3.4 research dossier
(`docs/research/PHASE-3.4-RESEARCH.md`).

## 1. Result

All 11 CI steps pass on a clean run (`infra/scripts/ci-local.sh` with `TURBO_FORCE=true`, nothing from cache): install, secrets scan,
dependency audit, formatting, build, lint, type check, unit, integration, OpenAPI drift and browser end-to-end.
Logs: `docs/verification/3.4-ci-run/`.

| Suite | Tests | Result | Coverage (lines) |
|---|---|---|---|
| Unit: `@md/engage` (new: time zones and Douala time, Cameroon holidays, recurrence, best times, inbox windows and SLA, boost rules, approval rules, report model, notification routing) | 32 | pass | 99.7% |
| Unit: `@md/connectors` (11 connectors, now with inbox and insights adapters) | 127 | pass | 98.2% |
| Unit: `@md/publishing` (queues incl. the new reply queue, notify routing) | 27 | pass | 98.2% |
| Unit: other packages (`core`, `preflight`, `media`, `studio`, `creative-library`, `api`, `worker`, `web`) | 144 | pass | 87.9 to 100% (web: see note) |
| Integration: database (RLS attacks incl. the new tables and the metrics hypertable, migrations 0006 → 0001 down and up, seed) | 15 | pass | n/a |
| Integration: API on real PostgreSQL 16 + TimescaleDB + Redis + S3 (all earlier suites + 18 new: campaigns, two-person boosts, approvals and the client link, calendar, inbox replies and the WhatsApp window, analytics and reports, notifications, clients) | 98 | pass | n/a |
| Integration: worker with real BullMQ (earlier suites + 18 new: replies, inbox and insights sync, WhatsApp intake, reports in PDF, XLSX and CSV, recurring posts, reminders, SLA, boost pacing, digests) | 26 | pass | n/a |
| Integration: `@md/media` and `@md/studio` (unchanged from 3.3) | 17 | pass | n/a |
| Browser E2E: Playwright + axe, real API and worker, fresh database (earlier suites + 9 new) | 57 | pass | n/a |
| **Total** | **543** | **0 failed** | |

New browser journeys (`apps/web/e2e/engage.spec.ts`, `shell.spec.ts`):
- **Approval to client sign-off:** a Marketing Manager approves the first step, makes a one-time review link; the client opens it
  without an account, in French, approves once; the link then stops working; the writer who asked is notified.
- **Two-person rule on boosts:** the person who asked for a boost is never offered Approve; the simulation banner is shown.
- **Inbox reply:** a Community Manager replies; the worker answers with a plain reason (sample channel) and offers a checked retry;
  the sender is notified.
- **Campaigns, calendar, inbox, analytics:** a campaign is created and appears in the list and Campaign Pulse; the analytics chart
  has a table view; a CSV report is built by the worker and offered for download.
- **Every new screen with data:** all 41 new screens (40 tabs of the seven modules plus Campaign Pulse) open in the sample
  workspace with **0 serious or critical accessibility issues** and no console errors.

Dependency audit (production): 0 known vulnerabilities (fflate and write-excel-file, both MIT, added). Secrets scan: 0 findings.
OpenAPI: 159 paths / 202 operations, no drift.

Note: web unit coverage counts only pure modules; the 41 new screens are covered by the browser run above.

## 2. Definition of done for 3.4 (from the build plan)

| Item | Evidence | Status |
|---|---|---|
| Campaigns, 6 tabs, incl. Boost & Paid Ads with two-person approval | Campaign List, Builder, Content Plan, A/B Variants, Boost & Paid Ads, Results; database check and API refuse the requester as approver; E2E | Done (no real spend, §5) |
| Calendar & Scheduler, 5 tabs, Cameroon holidays, Africa/Douala default | Month/Week/Day with drag to move, Queue & Time Slots, Best-Time Suggestions, Holidays & Events (3 years, estimated dates marked), Recurring Posts | Done |
| Approvals & Workflow, 5 tabs, guest review links | My Approvals, Workflows, Client Review Links, Comments & Versions, Audit Trail; public `/review/<token>` page; E2E journey | Done |
| Unified Inbox, 7 tabs, WhatsApp 24-hour window | All, Comments, Direct Messages, WhatsApp, Mentions, Saved Replies, Assignments & SLA; template needed after the window; paid replies show the cost first | Done |
| Analytics & Reports, 7 tabs, Timescale metrics, PDF/XLSX scheduled reports | Overview, By Platform, By Campaign, Post Performance, Audience, Competitors, Report Builder & Scheduled Reports; PDF, XLSX and CSV built by the worker and emailed as 7-day links | Done |
| Notifications, 4 tabs | Notification Center, Channels (email, digest, quiet hours), Rules, Delivery Log (addresses masked) | Done |
| Clients & Portfolio, 6 tabs | Portfolio Overview, Internal Work, Client Accounts, Contracts & Billing, Time & Ad Spend (append-only), Client Reports; internal and client totals never mixed | Done |
| Campaign Pulse and Delivery Log (deferred from 3.2) | Dashboard › Campaign Pulse; Notifications › Delivery Log | Done |
| Unit and integration tests per module | §1 | Done |
| E2E inbox reply and approval journeys | §1 | Done |
| Report export tests | Worker integration builds PDF, XLSX and CSV from the same model as the screen; E2E builds a CSV | Done |
| axe on every new screen, EN/FR | 41 screens, 0 issues; about 480 new keys per language, parity test | Done |

## 3. What works now (for a non-technical tester)

Open the workspace **"Mboa Foods SARL · sample data"** (fictional, 90 days of sample figures) to see everything with data.

1. **Campaigns:** create a campaign with a goal, dates, budget, channels and targets; add posts to its plan; compare two versions
   of a post and pick a winner once both have enough views; see results against targets; ask for a boost of a published
   Facebook or Instagram post (a second person approves it; it runs as a simulation).
2. **Calendar:** see posts by month, week or day and drag them to another day; set the queue's weekly time slots; see the best
   times learned from your own posts; Cameroon public holidays are already there; add your own events; make a post repeat.
3. **Approvals:** set who must approve posts, in order (people, roles or the client); approve, reject or ask for changes with a
   comment; send the client a link that works once for 7 days without an account; see every comment, version and decision.
4. **Inbox:** comments, Messenger, WhatsApp and mentions in one place; assign, set priority, see the response time left; reply
   with saved replies (type `/` and the shortcut); WhatsApp after 24 hours needs an approved template; a reply that may not have
   gone out is never resent on its own.
5. **Analytics:** totals and daily charts with a table view, by platform, by campaign, per post, audience, competitors; build a
   report (PDF, Excel or CSV) now or on a schedule, emailed to the people you list.
6. **Notifications:** choose in-app or email per event, a morning digest, and quiet hours; managers add team rules; the Delivery
   Log shows every message sent, with email addresses masked.
7. **Clients & Portfolio (owners):** internal and client work side by side, contracts with hours used, time and ad spend logs,
   and client report files.

Screens: `docs/verification/3.4-screens/` (106 images from the clean run: the 41 new screens with sample data, 12 journey steps, and the
earlier publishing and Studio screens re-taken in the same run).

## 4. Security review

Reviewed: about 95 new routes for tenant and workspace isolation and permissions, the public client review endpoints, the reply
path to the platforms, report files and links, the worker's cross-tenant scans, notification email content, and the money paths
(boosts, ad spend). The security checklist was followed by hand. Found and fixed during 3.4:

| # | Finding | Severity | Fix | Proof |
|---|---|---|---|---|
| S1 | My Approvals offered Approve on your own request (the API already refused it) | Low (integrity: misleading control) | The list only offers a decision the API accepts | API integration assertion; E2E |
| S2 | An answered conversation vanished from view when the reply moved it to "waiting on customer" | Low (usability: the outcome of the reply was hidden) | The conversation you opened stays open | E2E inbox journey |
| S3 | A used client link showed "not valid" only | Low (clarity) | "Not valid or already used", EN/FR | E2E |
| S4 | Replies on sample channels failed with a technical message | Low (clarity) | Plain reason: a sample channel has no real account | E2E inbox journey |

Controls confirmed: every new table is under row-level security (RLS attack tests include the metrics hypertable); client links are
32 random bytes stored only as a hash, single-use, 7 days, revocable, rate limited, `no-store` and `no-referrer`; the two-person rule on
boosts is enforced by the database as well as the API; ad spend is append-only and a negative correction needs a note; boosts never
spend in this version (the worker fails any boost not marked as simulation, with "Nothing was spent"); reply errors and logs never
carry tokens; a reply that may have reached the platform is not retried automatically; report files are stored per tenant and handed
out as short links; the PDF renderer runs offline with JavaScript off; CSV cells cannot carry spreadsheet formulas; the new md_system
uses (client link lookup in the API, the worker's scans across tenants) are registered in `docs/security/SYSTEM-ROLE-USES.md` and
guarded by the register tests.

Residual risk: none new beyond §6.

## 5. Decisions and deviations (Carl may change any of these)

- **No real ad spend.** Boosts run in simulation (`ADS_MODE=sandbox`). Live spend needs your written go-ahead and a Meta ad account.
- **Boosts are Meta only** (Facebook and Instagram) in this version, as in the research.
- **X inbox is off by default** because X bills every read; switch it on per channel in Channels if the cost is accepted.
- **TikTok comments are not synced** (no public API); the Inbox says so.
- **Views, not reach:** Facebook and Instagram stopped reporting reach on 15 June 2026, so totals use views; screens say so.
- **Sample workspace:** "Mboa Foods SARL · sample data" is seeded so the modules can be tried at once. Its channels have no account
  behind them, so replies there are refused with a plain message. It can be deleted like any workspace.
- **One ADR** records these choices: `docs/adr/0011-plan-engage-measure.md`.

## 6. Limits of this verification (honest list)

1. **Platforms:** inbox, insights and replies were tested against the built-in sandbox platforms and recorded fixtures, not live
   accounts. Live checks need DigiSol's real channels.
2. **Paid services not switched on:** WhatsApp paid service replies (beyond 1,000 a month), X reads and Meta ad spend each have a
   cost to agree before production.
3. **Email:** report and notification emails were verified up to the mail queue (content and delivery records), not through a real mail provider.
4. **Browsers:** Chromium only; Firefox, WebKit and mobile join in 3.7, with load tests.
5. **Next.js 16.5.x** security patch is expected on 15 December 2026; upgrade and re-run CI when it ships.

## 7. Next

After your approval of gate 3.4: sub-phase 3.5, money, messaging, AI and SEO (Billing with Campay, Fapshi and Stripe; SMS; Audience & Geo; AI Hub; SEO & Discoverability).
